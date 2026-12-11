// Koios as the chain upstream: the app runs with no provider key at all.
//
// The browser and the Moiety SDK read the chain in the Blockfrost API shape
// (Mesh's BlockfrostProvider pointed at /api/chain). When the server has no
// Demeter or Blockfrost key, /api/chain answers those same requests from a
// Koios instance (KOIOS_URL; the public tier needs no token): each Blockfrost
// endpoint the app uses maps to one Koios call (two for the protocol
// parameters), and the answer is rebuilt in the Blockfrost shape. The mapping
// functions are pure; `koiosAnswer` routes one request.
//
// Koios serves each host from a pool of independently synced instances and
// throttles bursts on its public tier. So calls are retried on 429 and 5xx
// with backoff, a submission that never reached a node is sent again, and the
// inputs of a transaction submitted here stay hidden from address reads for a
// few minutes, so an instance a block behind never hands a builder outputs
// that are already spent.

/** Where Koios lives, and the Authorization header when a token is set. */
export type KoiosUpstream = { base: string; headers: Record<string, string> };

export type Amount = { unit: string; quantity: string };

type KoiosAsset = { policy_id: string; asset_name: string | null; quantity: string | number };

export type KoiosScript = {
  hash?: string;
  script_hash?: string;
  type: string;
  bytes?: string | null;
  value?: unknown;
  size?: number | null;
};

export type KoiosUtxo = {
  tx_hash: string;
  tx_index: number;
  address?: string;
  payment_addr?: { bech32: string };
  value: string | number;
  datum_hash?: string | null;
  inline_datum?: { bytes: string } | null;
  reference_script?: KoiosScript | null;
  asset_list?: KoiosAsset[] | null;
  block_height?: number | null;
};

export type KoiosTx = {
  tx_hash: string;
  block_hash: string | null;
  block_height: number | null;
  absolute_slot: number;
  tx_timestamp: number;
  tx_block_index: number;
  tx_size: number;
  total_output: string;
  fee: string;
  deposit: string;
  invalid_before: string | number | null;
  invalid_after: string | number | null;
  inputs?: KoiosUtxo[] | null;
  collateral_inputs?: KoiosUtxo[] | null;
  reference_inputs?: KoiosUtxo[] | null;
  outputs: KoiosUtxo[];
  assets_minted?: unknown[] | null;
  plutus_contracts?: { valid_contract?: boolean | null }[] | null;
};

export type KoiosTip = {
  hash: string;
  epoch_no: number;
  abs_slot: number;
  epoch_slot: number;
  block_height?: number | null;
  block_no?: number | null;
  block_time: number;
};

export type KoiosMint = {
  tx_hash: string;
  block_time?: number | null;
  quantity: string | number;
  metadata?: { key: string; json: unknown }[] | null;
};

export type KoiosAssetHistory = {
  policy_id: string;
  asset_name: string | null;
  fingerprint?: string | null;
  minting_txs?: KoiosMint[] | null;
};

// ---------------------------------------------------------------- mappings (pure)

/** A Koios value (lovelace plus asset list) as a Blockfrost amount list. */
export function amountOf(lovelace: string | number, assets?: readonly KoiosAsset[] | null): Amount[] {
  return [
    { unit: "lovelace", quantity: String(lovelace) },
    ...(assets ?? []).map((a) => ({ unit: `${a.policy_id}${a.asset_name ?? ""}`, quantity: String(a.quantity) })),
  ];
}

const addressOf = (u: KoiosUtxo): string => u.address ?? u.payment_addr?.bech32 ?? "";

/** The output fields Blockfrost gives every UTxO. */
function outputFields(u: KoiosUtxo) {
  return {
    address: addressOf(u),
    amount: amountOf(u.value, u.asset_list),
    data_hash: u.datum_hash ?? null,
    inline_datum: u.inline_datum?.bytes ?? null,
    reference_script_hash: u.reference_script?.hash ?? null,
  };
}

/** One entry of Blockfrost's `addresses/{address}/utxos`. Koios gives no block hash for it, so `block` is left out. */
export function addressUtxo(u: KoiosUtxo) {
  return { ...outputFields(u), tx_hash: u.tx_hash, tx_index: u.tx_index, output_index: u.tx_index };
}

const byOutRef = (a: KoiosUtxo, b: KoiosUtxo) =>
  a.tx_hash === b.tx_hash ? a.tx_index - b.tx_index : a.tx_hash < b.tx_hash ? -1 : 1;

/**
 * Blockfrost's `txs/{hash}/utxos`: spent, collateral and reference inputs
 * (flagged), and the outputs in index order. The collateral return output is
 * left out: it exists only for a transaction whose scripts failed.
 */
export function txUtxos(tx: KoiosTx) {
  const input = (u: KoiosUtxo, collateral: boolean, reference: boolean) => ({
    ...outputFields(u),
    tx_hash: u.tx_hash,
    output_index: u.tx_index,
    collateral,
    reference,
  });
  return {
    hash: tx.tx_hash,
    inputs: [
      ...[...(tx.inputs ?? [])].sort(byOutRef).map((u) => input(u, false, false)),
      ...[...(tx.collateral_inputs ?? [])].sort(byOutRef).map((u) => input(u, true, false)),
      ...[...(tx.reference_inputs ?? [])].sort(byOutRef).map((u) => input(u, false, true)),
    ],
    outputs: [...tx.outputs]
      .sort((a, b) => a.tx_index - b.tx_index)
      .map((u) => ({ ...outputFields(u), output_index: u.tx_index, collateral: false })),
  };
}

/** Sum of Blockfrost amount lists, lovelace first. */
function sumAmounts(lists: readonly Amount[][]): Amount[] {
  const totals = new Map<string, bigint>([["lovelace", 0n]]);
  for (const list of lists) for (const a of list) totals.set(a.unit, (totals.get(a.unit) ?? 0n) + BigInt(a.quantity));
  return [...totals].map(([unit, quantity]) => ({ unit, quantity: quantity.toString() }));
}

const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** Blockfrost's `txs/{hash}`: the fields Koios can fill. */
export function txSummary(tx: KoiosTx) {
  const contracts = tx.plutus_contracts ?? [];
  return {
    hash: tx.tx_hash,
    block: tx.block_hash,
    block_height: tx.block_height,
    block_time: tx.tx_timestamp,
    slot: tx.absolute_slot,
    index: tx.tx_block_index,
    output_amount: sumAmounts(tx.outputs.map((u) => amountOf(u.value, u.asset_list))),
    fees: String(tx.fee),
    deposit: String(tx.deposit ?? "0"),
    size: tx.tx_size,
    invalid_before: text(tx.invalid_before),
    invalid_hereafter: text(tx.invalid_after),
    asset_mint_or_burn_count: (tx.assets_minted ?? []).length,
    redeemer_count: contracts.length,
    valid_contract: contracts.every((c) => c.valid_contract !== false),
  };
}

/**
 * Blockfrost's `txs/{hash}/metadata` (`[{ label, json_metadata }]`, by label)
 * from Koios's `tx_metadata` object or `asset_history`'s `[{ key, json }]`.
 */
export function txMetadata(metadata: Record<string, unknown> | { key: string; json: unknown }[] | null | undefined) {
  if (!metadata) return [];
  const entries: [string, unknown][] = Array.isArray(metadata)
    ? metadata.map((m) => [String(m.key), m.json])
    : Object.entries(metadata);
  return entries
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([label, json]) => ({ label, json_metadata: json }));
}

/**
 * Blockfrost's `assets/{unit}/history`, oldest first. Each row also carries
 * the block time (the app sorts by it when every row has one).
 */
export function assetHistory(row: KoiosAssetHistory) {
  return [...(row.minting_txs ?? [])]
    .sort((a, b) => (a.block_time ?? 0) - (b.block_time ?? 0))
    .map((t) => {
      const q = BigInt(t.quantity);
      return {
        tx_hash: t.tx_hash,
        action: q < 0n ? "burned" : "minted",
        amount: (q < 0n ? -q : q).toString(),
        block_time: t.block_time ?? null,
      };
    });
}

/** Blockfrost's `assets/{unit}`, from the asset's mint history (supply, first mint, count). */
export function assetSummary(row: KoiosAssetHistory) {
  const history = assetHistory(row);
  const supply = history.reduce((s, h) => s + (h.action === "burned" ? -BigInt(h.amount) : BigInt(h.amount)), 0n);
  return {
    asset: `${row.policy_id}${row.asset_name ?? ""}`,
    policy_id: row.policy_id,
    asset_name: row.asset_name || null,
    fingerprint: row.fingerprint ?? null,
    quantity: supply.toString(),
    initial_mint_tx_hash: history.find((h) => h.action === "minted")?.tx_hash ?? null,
    mint_or_burn_count: history.length,
    onchain_metadata: null,
    onchain_metadata_standard: null,
    onchain_metadata_extra: null,
    metadata: null,
  };
}

/** Blockfrost's `assets/{unit}/addresses`. */
export const assetHolders = (rows: readonly { payment_address: string; quantity: string | number }[]) =>
  rows.map((r) => ({ address: r.payment_address, quantity: String(r.quantity) }));

/** Blockfrost's `blocks/latest` from Koios's `tip` (the fields a tip gives; the rest are null). */
export function latestBlock(tip: KoiosTip) {
  return {
    time: tip.block_time,
    height: tip.block_height ?? tip.block_no ?? null,
    hash: tip.hash,
    slot: tip.abs_slot,
    epoch: tip.epoch_no,
    epoch_slot: tip.epoch_slot,
    slot_leader: null,
    size: null,
    tx_count: null,
    output: null,
    fees: null,
    block_vrf: null,
    op_cert: null,
    op_cert_counter: null,
    previous_block: null,
    next_block: null,
    confirmations: 0,
  };
}

/**
 * Blockfrost's `epochs/{epoch}/parameters` from Koios's `epoch_params`.
 * Mesh reads the cost models from `cost_models_raw` (one integer list per
 * Plutus version, PlutusV3 included); Koios has no named form, so
 * `cost_models` is null.
 */
export function protocolParameters(p: Record<string, unknown>) {
  const models = (p.cost_models ?? {}) as Record<string, unknown>;
  const raw: Record<string, number[]> = {};
  for (const [language, list] of Object.entries(models)) if (Array.isArray(list)) raw[language] = list as number[];
  const n = (key: string) => (p[key] === undefined ? null : p[key]);
  const s = (key: string) => text(p[key]);
  return {
    epoch: n("epoch_no"),
    min_fee_a: n("min_fee_a"),
    min_fee_b: n("min_fee_b"),
    max_block_size: n("max_block_size"),
    max_tx_size: n("max_tx_size"),
    max_block_header_size: n("max_bh_size"),
    key_deposit: s("key_deposit"),
    pool_deposit: s("pool_deposit"),
    e_max: n("max_epoch"),
    n_opt: n("optimal_pool_count"),
    a0: n("influence"),
    rho: n("monetary_expand_rate"),
    tau: n("treasury_growth_rate"),
    decentralisation_param: n("decentralisation"),
    extra_entropy: n("extra_entropy"),
    protocol_major_ver: n("protocol_major"),
    protocol_minor_ver: n("protocol_minor"),
    min_utxo: s("min_utxo_value"),
    min_pool_cost: s("min_pool_cost"),
    nonce: n("nonce"),
    cost_models: null,
    cost_models_raw: raw,
    price_mem: n("price_mem"),
    price_step: n("price_step"),
    max_tx_ex_mem: s("max_tx_ex_mem"),
    max_tx_ex_steps: s("max_tx_ex_steps"),
    max_block_ex_mem: s("max_block_ex_mem"),
    max_block_ex_steps: s("max_block_ex_steps"),
    max_val_size: s("max_val_size"),
    collateral_percent: n("collateral_percent"),
    max_collateral_inputs: n("max_collateral_inputs"),
    coins_per_utxo_size: s("coins_per_utxo_size"),
    coins_per_utxo_word: s("coins_per_utxo_size"),
    pvt_motion_no_confidence: n("pvt_motion_no_confidence"),
    pvt_committee_normal: n("pvt_committee_normal"),
    pvt_committee_no_confidence: n("pvt_committee_no_confidence"),
    pvt_hard_fork_initiation: n("pvt_hard_fork_initiation"),
    pvt_p_p_security_group: n("pvtpp_security_group"),
    pvtpp_security_group: n("pvtpp_security_group"),
    dvt_motion_no_confidence: n("dvt_motion_no_confidence"),
    dvt_committee_normal: n("dvt_committee_normal"),
    dvt_committee_no_confidence: n("dvt_committee_no_confidence"),
    dvt_update_to_constitution: n("dvt_update_to_constitution"),
    dvt_hard_fork_initiation: n("dvt_hard_fork_initiation"),
    dvt_p_p_network_group: n("dvt_p_p_network_group"),
    dvt_p_p_economic_group: n("dvt_p_p_economic_group"),
    dvt_p_p_technical_group: n("dvt_p_p_technical_group"),
    dvt_p_p_gov_group: n("dvt_p_p_gov_group"),
    dvt_treasury_withdrawal: n("dvt_treasury_withdrawal"),
    committee_min_size: s("committee_min_size"),
    committee_max_term_length: s("committee_max_term_length"),
    gov_action_lifetime: s("gov_action_lifetime"),
    gov_action_deposit: s("gov_action_deposit"),
    drep_deposit: s("drep_deposit"),
    drep_activity: s("drep_activity"),
    min_fee_ref_script_cost_per_byte: n("min_fee_ref_script_cost_per_byte"),
  };
}

const isPlutus = (s: KoiosScript) => s.type.startsWith("plutus");

/** Blockfrost's `scripts/{hash}`: Koios names native scripts timelock or multisig, Blockfrost timelock. */
export const scriptSummary = (s: KoiosScript) => ({
  script_hash: s.script_hash ?? s.hash ?? null,
  type: isPlutus(s) ? s.type : "timelock",
  serialised_size: s.size ?? null,
});

/** Blockfrost's `scripts/{hash}/cbor` (null for a native script). */
export const scriptCbor = (s: KoiosScript) => ({ cbor: isPlutus(s) ? (s.bytes ?? null) : null });

/** Blockfrost's `scripts/{hash}/json` (null for a Plutus script). */
export const scriptJson = (s: KoiosScript) => ({ json: isPlutus(s) ? null : (s.value ?? null) });

type V5TxIn = { txId: string; index: number };
type V5TxOut = {
  address: string;
  value?: { coins?: number | string } & Record<string, unknown>;
  datumHash?: string;
  datum?: string;
  script?: Record<string, unknown>;
};

/**
 * The extra UTxOs of a Blockfrost evaluate request (Ogmios v5 pairs, as Mesh
 * sends them) as Ogmios v6 `additionalUtxo` for Koios's `evaluateTransaction`.
 */
export function ogmiosAdditionalUtxo(set: unknown): Record<string, unknown>[] {
  if (!Array.isArray(set)) return [];
  return set.flatMap((entry) => {
    if (!Array.isArray(entry) || entry.length < 2) return [];
    const [txIn, txOut] = entry as [V5TxIn, V5TxOut];
    const { coins, ...assets } = txOut.value ?? {};
    const utxo: Record<string, unknown> = {
      transaction: { id: txIn.txId },
      index: txIn.index,
      address: txOut.address,
      value: { ada: { lovelace: Number(coins ?? 0) }, ...assets },
    };
    if (txOut.datumHash) utxo.datumHash = txOut.datumHash;
    if (txOut.datum) utxo.datum = txOut.datum;
    const [script] = Object.entries(txOut.script ?? {});
    if (script) utxo.script = script[0] === "native" ? { language: "native", json: script[1] } : { language: script[0], cbor: script[1] };
    return [utxo];
  });
}

// Ogmios v6 redeemer purposes, as Ogmios v5 (and Blockfrost) name them.
const V5_PURPOSE: Record<string, string> = {
  spend: "spend",
  mint: "mint",
  publish: "certificate",
  withdraw: "withdrawal",
  vote: "vote",
  propose: "propose",
};

type V6Evaluation = { validator: { purpose: string; index: number } | string; budget: { memory: number; cpu: number } };

/**
 * Koios's `evaluateTransaction` answer (Ogmios v6 JSON-RPC) as Blockfrost's
 * `utils/txs/evaluate` answer (Ogmios v5): `result.EvaluationResult` keyed
 * `spend:0`, `mint:1`, ..., or `result.EvaluationFailure` with the error.
 */
export function blockfrostEvaluation(answer: unknown): Record<string, unknown> {
  const envelope = { type: "jsonwsp/response", version: "1.0", servicename: "ogmios", methodname: "EvaluateTx", reflection: null };
  const reply = (answer ?? {}) as { result?: unknown; error?: unknown };
  if (!Array.isArray(reply.result)) return { ...envelope, result: { EvaluationFailure: reply.error ?? reply } };
  const budgets: Record<string, { memory: number; steps: number }> = {};
  for (const item of reply.result as V6Evaluation[]) {
    const [purpose, index] =
      typeof item.validator === "string" ? item.validator.split(":") : [item.validator.purpose, String(item.validator.index)];
    budgets[`${V5_PURPOSE[purpose] ?? purpose}:${index}`] = { memory: item.budget.memory, steps: item.budget.cpu };
  }
  return { ...envelope, result: { EvaluationResult: budgets } };
}

/** One Blockfrost page (`page` from 1, `count` up to 100, `order` asc|desc) of rows held oldest first. */
export function pageOf<T>(rows: readonly T[], query: URLSearchParams): T[] {
  const page = Math.max(1, Number.parseInt(query.get("page") ?? "", 10) || 1);
  const count = Math.min(100, Math.max(1, Number.parseInt(query.get("count") ?? "", 10) || 100));
  const ordered = query.get("order") === "desc" ? [...rows].reverse() : rows;
  return ordered.slice((page - 1) * count, page * count);
}

// ---------------------------------------------------------------- talking to Koios

export type KoiosDeps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  /** The out refs (`txhash#index`) a signed transaction spends. */
  spentBy: (txCbor: string) => Promise<string[]>;
};

async function inputsOf(txCbor: string): Promise<string[]> {
  const { deserializeTx } = await import("@meshsdk/core-cst");
  return deserializeTx(txCbor)
    .body()
    .inputs()
    .values()
    .map((i) => `${i.transactionId()}#${Number(i.index())}`);
}

const liveDeps: KoiosDeps = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  spentBy: inputsOf,
};

class KoiosError extends Error {
  constructor(
    readonly endpoint: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`Koios ${endpoint}: HTTP ${status} ${body.slice(0, 300)}`);
  }
}

type Reply = { status: number; body: string };

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRIES = 5;

// A few calls at a time: the public tier throttles bursts.
const MAX_IN_FLIGHT = 4;
let inFlight = 0;
const queued: (() => void)[] = [];
async function limited<T>(task: () => Promise<T>): Promise<T> {
  while (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((go) => queued.push(go));
  inFlight += 1;
  try {
    return await task();
  } finally {
    inFlight -= 1;
    queued.shift()?.();
  }
}

type Call = { query?: Record<string, string>; json?: unknown; cbor?: Uint8Array };

/** One Koios call, retried while the answer is transient (throttled, a server error, a node out of reach). */
async function call(up: KoiosUpstream, deps: KoiosDeps, method: "GET" | "POST", endpoint: string, c: Call = {}): Promise<Reply> {
  const search = c.query ? `?${new URLSearchParams(c.query)}` : "";
  const headers: Record<string, string> = { accept: "application/json", ...up.headers };
  let body: BodyInit | undefined;
  if (c.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(c.json);
  } else if (c.cbor) {
    headers["content-type"] = "application/cbor";
    body = new Uint8Array(c.cbor).buffer;
  }
  for (let attempt = 0; ; attempt++) {
    let reply: Reply | null = null;
    let failure: unknown = null;
    let retryAfter = 0;
    try {
      const res = await limited(() =>
        deps.fetch(`${up.base}/${endpoint}${search}`, { method, headers, body, cache: "no-store", signal: AbortSignal.timeout(30_000) }),
      );
      reply = { status: res.status, body: await res.text() };
      retryAfter = Number(res.headers.get("retry-after")) || 0;
    } catch (error) {
      failure = error;
    }
    // A submit API that cannot reach its node answers 400 with
    // TxSubmitConnectionError: the transaction reached no node, so sending it
    // again is safe.
    const transient =
      reply === null || RETRY_STATUS.has(reply.status) || (reply.status === 400 && reply.body.includes("TxSubmitConnectionError"));
    if (!transient) return reply!;
    if (attempt >= RETRIES) {
      if (reply) return reply;
      throw failure;
    }
    await deps.sleep(Math.max(retryAfter * 1000, Math.min(400 * 2 ** attempt, 8000)));
  }
}

// Identical reads made at the same moment share one call.
const pending = new Map<string, Promise<Reply>>();
function read(up: KoiosUpstream, deps: KoiosDeps, method: "GET" | "POST", endpoint: string, c: Call = {}): Promise<Reply> {
  const key = `${up.base} ${method} ${endpoint} ${JSON.stringify(c.query ?? {})} ${JSON.stringify(c.json ?? null)}`;
  const hit = pending.get(key);
  if (hit) return hit;
  const running = call(up, deps, method, endpoint, c).finally(() => pending.delete(key));
  pending.set(key, running);
  return running;
}

/** The JSON array a Koios read answers, or a KoiosError. */
async function rows<T>(up: KoiosUpstream, deps: KoiosDeps, method: "GET" | "POST", endpoint: string, c: Call = {}): Promise<T[]> {
  const reply = await read(up, deps, method, endpoint, c);
  if (reply.status !== 200) throw new KoiosError(endpoint, reply.status, reply.body);
  const data = JSON.parse(reply.body) as unknown;
  if (!Array.isArray(data)) throw new KoiosError(endpoint, 502, "the answer is not a list");
  return data as T[];
}

const PAGE = 1000;
const MAX_ROWS = 20_000;

/** Every row of a Koios list, PAGE rows per call. */
async function allRows<T>(up: KoiosUpstream, deps: KoiosDeps, method: "GET" | "POST", endpoint: string, c: Call): Promise<T[]> {
  const all: T[] = [];
  for (let offset = 0; offset < MAX_ROWS; offset += PAGE) {
    const page = await rows<T>(up, deps, method, endpoint, {
      ...c,
      query: { ...c.query, offset: String(offset), limit: String(PAGE) },
    });
    all.push(...page);
    if (page.length < PAGE) break;
  }
  return all;
}

// ---------------------------------------------------------------- what the server keeps

/** Bounded insert: a full map starts over (everything in these maps can be read again). */
function keep<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  if (map.size >= limit) map.clear();
  map.set(key, value);
}

// Scripts never change; Koios hands their bytes along with address UTxOs.
const scripts = new Map<string, KoiosScript>();
const keepScript = (s: KoiosScript | null | undefined) => {
  const hash = s?.hash ?? s?.script_hash;
  if (s && hash && (s.bytes || s.value)) keep(scripts, hash, { ...s, hash }, 1000);
};

// Metadata never changes; the mint history carries it for each mint.
const metadata = new Map<string, ReturnType<typeof txMetadata>>();

// Inputs of transactions submitted here, until an instance a block behind can
// no longer show them as unspent.
const SPENT_MS = 5 * 60_000;
const spent = new Map<string, number>();
const isSpent = (u: KoiosUtxo) => {
  const until = spent.get(`${u.tx_hash}#${u.tx_index}`);
  return until !== undefined && until > Date.now();
};

// The UTxO set of an address as read for page 1, so the following pages of the
// same listing come from the same read.
const SNAPSHOT_MS = 30_000;
const snapshots = new Map<string, { at: number; utxos: KoiosUtxo[] }>();

// ---------------------------------------------------------------- answering Blockfrost requests

const REASONS: Record<number, string> = {
  400: "Bad Request",
  404: "Not Found",
  429: "Usage Limit Reached",
  501: "Not Implemented",
  502: "Bad Gateway",
};

const answer = (body: unknown, status = 200) => Response.json(body, { status });
const failure = (status: number, message: string) =>
  answer({ status_code: status, error: REASONS[status] ?? "Error", message }, status);
const notFound = () => failure(404, "The requested component has not been found.");

const splitUnit = (unit: string) => ({ _asset_policy: unit.slice(0, 56), _asset_name: unit.slice(56) });

const HEX = /^(?:[0-9a-f]{2})+$/i;
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** A transaction as Mesh sends it: CBOR bytes, or the CBOR as hex text. */
function txBytes(body: Uint8Array): { hex: string; bytes: Uint8Array } {
  const asText = new TextDecoder().decode(body).trim().replace(/^"|"$/g, "");
  if (asText.length > 0 && HEX.test(asText)) return { hex: asText.toLowerCase(), bytes: Uint8Array.from(Buffer.from(asText, "hex")) };
  return { hex: toHex(body), bytes: body };
}

async function addressUtxos(up: KoiosUpstream, deps: KoiosDeps, address: string, query: URLSearchParams): Promise<KoiosUtxo[]> {
  const page = Number.parseInt(query.get("page") ?? "1", 10) || 1;
  const kept = snapshots.get(address);
  if (page > 1 && kept && Date.now() - kept.at < SNAPSHOT_MS) return kept.utxos;
  const utxos = await allRows<KoiosUtxo>(up, deps, "POST", "address_utxos", {
    query: { order: "block_height.asc,tx_hash.asc,tx_index.asc" },
    json: { _addresses: [address], _extended: true },
  });
  for (const u of utxos) keepScript(u.reference_script);
  keep(snapshots, address, { at: Date.now(), utxos }, 500);
  return utxos;
}

async function txInfo(up: KoiosUpstream, deps: KoiosDeps, hash: string, inputs: boolean): Promise<KoiosTx | null> {
  const [tx] = await rows<KoiosTx>(up, deps, "POST", "tx_info", {
    json: {
      _tx_hashes: [hash],
      _inputs: inputs,
      _metadata: false,
      _assets: true,
      _withdrawals: false,
      _certs: false,
      _scripts: true,
      // Without bytecode Koios gives an inline datum as JSON only (its
      // `bytes` null); the SDK decodes datums from their CBOR.
      _bytecode: true,
    },
  });
  return tx ?? null;
}

async function assetRow(up: KoiosUpstream, deps: KoiosDeps, unit: string): Promise<KoiosAssetHistory | null> {
  const [row] = await rows<KoiosAssetHistory>(up, deps, "GET", "asset_history", { query: splitUnit(unit) });
  if (!row) return null;
  for (const mint of row.minting_txs ?? []) {
    if (mint.metadata !== undefined) keep(metadata, mint.tx_hash, txMetadata(mint.metadata), 2000);
  }
  return row;
}

async function script(up: KoiosUpstream, deps: KoiosDeps, hash: string): Promise<KoiosScript | null> {
  const hit = scripts.get(hash);
  if (hit) return hit;
  const [row] = await rows<KoiosScript>(up, deps, "POST", "script_info", { json: { _script_hashes: [hash] } });
  if (!row) return null;
  keepScript(row);
  return { ...row, hash };
}

async function submit(up: KoiosUpstream, deps: KoiosDeps, body: Uint8Array): Promise<Response> {
  const tx = txBytes(body);
  const reply = await call(up, deps, "POST", "submittx", { cbor: tx.bytes });
  if (reply.status !== 200 && reply.status !== 202) {
    return failure(reply.status === 429 || reply.status >= 500 ? 502 : 400, reply.body.slice(0, 2000) || `HTTP ${reply.status}`);
  }
  try {
    const until = Date.now() + SPENT_MS;
    for (const ref of await deps.spentBy(tx.hex)) keep(spent, ref, until, 5000);
  } catch {
    // The node accepted it; reads simply go unfiltered.
  }
  let hash: unknown = reply.body.trim();
  try {
    hash = JSON.parse(reply.body);
  } catch {
    // a bare hash
  }
  return answer(hash);
}

async function evaluate(up: KoiosUpstream, deps: KoiosDeps, body: Uint8Array, withUtxos: boolean): Promise<Response> {
  let cbor: string;
  let additionalUtxo: Record<string, unknown>[] = [];
  if (withUtxos) {
    const request = JSON.parse(new TextDecoder().decode(body)) as { cbor?: string; additionalUtxoSet?: unknown };
    if (typeof request.cbor !== "string") return failure(400, "Missing cbor");
    cbor = request.cbor;
    additionalUtxo = ogmiosAdditionalUtxo(request.additionalUtxoSet);
  } else {
    cbor = txBytes(body).hex;
  }
  const reply = await call(up, deps, "POST", "ogmios", {
    json: {
      jsonrpc: "2.0",
      method: "evaluateTransaction",
      params: { transaction: { cbor }, ...(additionalUtxo.length > 0 && { additionalUtxo }) },
      id: null,
    },
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.body);
  } catch {
    throw new KoiosError("ogmios", reply.status, reply.body);
  }
  return answer(blockfrostEvaluation(parsed));
}

async function route(
  up: KoiosUpstream,
  deps: KoiosDeps,
  method: string,
  path: string,
  query: URLSearchParams,
  body: Uint8Array | null,
): Promise<Response> {
  if (method === "POST") {
    if (path === "tx/submit") return submit(up, deps, body ?? new Uint8Array());
    if (path === "utils/txs/evaluate") return evaluate(up, deps, body ?? new Uint8Array(), false);
    if (path === "utils/txs/evaluate/utxos") return evaluate(up, deps, body ?? new Uint8Array(), true);
    return failure(501, `POST ${path} is not served through Koios`);
  }

  let m: RegExpMatchArray | null;
  if ((m = path.match(/^addresses\/([a-z0-9_]+)\/utxos(?:\/(lovelace|[a-f0-9]{56,120}))?$/))) {
    const [, address, unit] = m;
    let utxos = (await addressUtxos(up, deps, address, query)).filter((u) => !isSpent(u));
    if (unit && unit !== "lovelace") utxos = utxos.filter((u) => (u.asset_list ?? []).some((a) => `${a.policy_id}${a.asset_name ?? ""}` === unit));
    return answer(pageOf(utxos.map(addressUtxo), query));
  }
  if ((m = path.match(/^txs\/([a-f0-9]{64})\/utxos$/))) {
    const tx = await txInfo(up, deps, m[1], true);
    return tx ? answer(txUtxos(tx)) : notFound();
  }
  if ((m = path.match(/^txs\/([a-f0-9]{64})\/metadata$/))) {
    const hit = metadata.get(m[1]);
    if (hit) return answer(hit);
    const [row] = await rows<{ tx_hash: string; metadata: Record<string, unknown> | null }>(up, deps, "POST", "tx_metadata", {
      json: { _tx_hashes: [m[1]] },
    });
    if (!row) return notFound();
    const entries = txMetadata(row.metadata);
    keep(metadata, m[1], entries, 2000);
    return answer(entries);
  }
  if ((m = path.match(/^txs\/([a-f0-9]{64})$/))) {
    const tx = await txInfo(up, deps, m[1], false);
    return tx ? answer(txSummary(tx)) : notFound();
  }
  if ((m = path.match(/^assets\/([a-f0-9]{56,120})\/history$/))) {
    const row = await assetRow(up, deps, m[1]);
    return row ? answer(pageOf(assetHistory(row), query)) : notFound();
  }
  if ((m = path.match(/^assets\/([a-f0-9]{56,120})\/addresses$/))) {
    const holders = await allRows<{ payment_address: string; quantity: string }>(up, deps, "GET", "asset_addresses", {
      query: splitUnit(m[1]),
    });
    return answer(pageOf(assetHolders(holders), query));
  }
  if ((m = path.match(/^assets\/([a-f0-9]{56,120})$/))) {
    const row = await assetRow(up, deps, m[1]);
    return row ? answer(assetSummary(row)) : notFound();
  }
  if (path === "blocks/latest") {
    const [tip] = await rows<KoiosTip>(up, deps, "GET", "tip");
    return tip ? answer(latestBlock(tip)) : failure(502, "Koios returned no tip");
  }
  if ((m = path.match(/^epochs\/(latest|\d+)\/parameters$/))) {
    let epoch = m[1];
    if (epoch === "latest") {
      const [tip] = await rows<KoiosTip>(up, deps, "GET", "tip");
      if (!tip) return failure(502, "Koios returned no tip");
      epoch = String(tip.epoch_no);
    }
    const [params] = await rows<Record<string, unknown>>(up, deps, "GET", "epoch_params", { query: { _epoch_no: epoch } });
    return params ? answer(protocolParameters(params)) : notFound();
  }
  if ((m = path.match(/^scripts\/([a-f0-9]{56})(\/cbor|\/json)?$/))) {
    const s = await script(up, deps, m[1]);
    if (!s) return notFound();
    return answer(m[2] === "/cbor" ? scriptCbor(s) : m[2] === "/json" ? scriptJson(s) : scriptSummary(s));
  }
  return failure(501, `GET ${path} is not served through Koios`);
}

/**
 * Answer one Blockfrost-shaped request (`path` without the leading slash, the
 * paging query, the raw POST body) from Koios.
 */
export async function koiosAnswer(
  up: KoiosUpstream,
  method: string,
  path: string,
  query: URLSearchParams,
  body: Uint8Array | null,
  deps: KoiosDeps = liveDeps,
): Promise<Response> {
  try {
    return await route(up, deps, method, path, query, body);
  } catch (error) {
    if (!(error instanceof KoiosError)) throw error;
    const status = error.status === 429 || error.status >= 500 ? 502 : error.status;
    return failure(status, error.message);
  }
}

/**
 * An axios-shaped client that answers Mesh's BlockfrostProvider from Koios in
 * this process (for server-side senders such as the demo faucet).
 */
export function koiosAxios(up: KoiosUpstream, deps: KoiosDeps = liveDeps) {
  const ask = async (method: string, url: string, body: Uint8Array | null) => {
    const target = new URL(url.replace(/^\/+/, ""), "http://koios.local/");
    const res = await koiosAnswer(up, method, target.pathname.slice(1), target.searchParams, body, deps);
    const raw = await res.text();
    let data: unknown = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      // not JSON
    }
    return { status: res.status, data };
  };
  return {
    get: (url: string) => ask("GET", url, null),
    post: (url: string, body: unknown) =>
      ask(
        "POST",
        url,
        body instanceof Uint8Array ? body : new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)),
      ),
  };
}
