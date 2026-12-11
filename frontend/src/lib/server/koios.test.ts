import { describe, expect, it } from "vitest";

import {
  addressUtxo,
  amountOf,
  assetHistory,
  assetSummary,
  blockfrostEvaluation,
  type KoiosDeps,
  koiosAnswer,
  koiosAxios,
  type KoiosTx,
  type KoiosUtxo,
  latestBlock,
  ogmiosAdditionalUtxo,
  pageOf,
  protocolParameters,
  scriptCbor,
  scriptJson,
  scriptSummary,
  txMetadata,
  txSummary,
  txUtxos,
} from "./koios";

// Shapes as preprod Koios answers them (values shortened).
const POLICY = "2f30a5f43188c6e1bce13f8493317b3ebbd12c5234510b8d0d7fbe8f";
const MARKET_ID = "477eee258a428bfe4fc1889d8baa62925b811437e0d1f4871ad52159";
const MARKET_ADDR = "addr_test1wqhnpf05xxyvdcduuylcfye30vlth5fv2g69zzudp4lmarclwhhk9";
const TX = "68585b0b1b122d795f3ddce615818cff21063d4fc908fb99a10bca644df90d5b";
const hash = (c: string) => c.repeat(64);

const marketUtxo: KoiosUtxo = {
  tx_hash: TX,
  tx_index: 0,
  address: MARKET_ADDR,
  value: "2086040",
  datum_hash: "8c0b97987890727a9c587ad966bc3190c7b641146e14dc45c8f9044961202ca0",
  inline_datum: { bytes: "d8799f5820a3a6ff" },
  reference_script: null,
  asset_list: [{ policy_id: POLICY, asset_name: MARKET_ID, quantity: "1" }],
  block_height: 5516408,
};

const refUtxo = (index: number, address = "addr_test1wpfdc02rkmfyvh5kzzwwwk4kr2l9a8qa3g7feehl3ga022qez7f2d"): KoiosUtxo => ({
  tx_hash: hash("b"),
  tx_index: index,
  payment_addr: { bech32: address },
  value: "20067360",
  datum_hash: null,
  inline_datum: null,
  reference_script: { hash: POLICY, type: "plutusV3", bytes: null, size: 4446 },
  asset_list: [],
});

describe("values and UTxOs", () => {
  it("puts lovelace first and names assets by policy and name", () => {
    expect(amountOf("5", [{ policy_id: POLICY, asset_name: "ab", quantity: 3 }])).toEqual([
      { unit: "lovelace", quantity: "5" },
      { unit: `${POLICY}ab`, quantity: "3" },
    ]);
    expect(amountOf(7, null)).toEqual([{ unit: "lovelace", quantity: "7" }]);
  });

  it("maps an address UTxO to Blockfrost's fields", () => {
    expect(addressUtxo(marketUtxo)).toEqual({
      address: MARKET_ADDR,
      tx_hash: TX,
      tx_index: 0,
      output_index: 0,
      amount: [
        { unit: "lovelace", quantity: "2086040" },
        { unit: `${POLICY}${MARKET_ID}`, quantity: "1" },
      ],
      data_hash: marketUtxo.datum_hash,
      inline_datum: "d8799f5820a3a6ff",
      reference_script_hash: null,
    });
    expect(addressUtxo(refUtxo(2)).reference_script_hash).toBe(POLICY);
  });

  it("pages oldest first, 100 to a page, and backwards with order=desc", () => {
    const rows = Array.from({ length: 250 }, (_, i) => i);
    expect(pageOf(rows, new URLSearchParams())).toHaveLength(100);
    expect(pageOf(rows, new URLSearchParams("page=3"))).toEqual(rows.slice(200));
    expect(pageOf(rows, new URLSearchParams("page=4"))).toEqual([]);
    expect(pageOf(rows, new URLSearchParams("count=2&order=desc"))).toEqual([249, 248]);
  });
});

const tx: KoiosTx = {
  tx_hash: hash("a"),
  block_hash: hash("f"),
  block_height: 5516369,
  absolute_slot: 141304468,
  tx_timestamp: 1796987668,
  tx_block_index: 0,
  tx_size: 12397,
  total_output: "40134720",
  fee: "700893",
  deposit: "0",
  invalid_before: null,
  invalid_after: 141304999,
  inputs: [refUtxo(1, "addr_test1qz5"), { ...refUtxo(0, "addr_test1qz5"), tx_hash: hash("0") }],
  collateral_inputs: [{ ...refUtxo(3, "addr_test1qz5"), reference_script: null }],
  reference_inputs: [refUtxo(2)],
  outputs: [
    { ...marketUtxo, tx_hash: hash("a"), tx_index: 1 },
    { ...refUtxo(0), tx_hash: hash("a") },
  ],
  assets_minted: [{}],
  plutus_contracts: [{ valid_contract: true }, { valid_contract: true }],
};

describe("transactions", () => {
  it("lists inputs in ledger order with collateral and reference inputs flagged, outputs by index", () => {
    const u = txUtxos(tx);
    expect(u.hash).toBe(hash("a"));
    expect(u.inputs.map((i) => [i.tx_hash, i.output_index, i.collateral, i.reference])).toEqual([
      [hash("0"), 0, false, false],
      [hash("b"), 1, false, false],
      [hash("b"), 3, true, false],
      [hash("b"), 2, false, true],
    ]);
    expect(u.outputs.map((o) => o.output_index)).toEqual([0, 1]);
    expect(u.outputs[1]).toMatchObject({ address: MARKET_ADDR, inline_datum: "d8799f5820a3a6ff", collateral: false });
    expect(u.outputs[0].reference_script_hash).toBe(POLICY);
  });

  it("summarises a transaction as Blockfrost's txs/{hash}", () => {
    const s = txSummary(tx);
    expect(s).toMatchObject({
      hash: hash("a"),
      block: hash("f"),
      block_height: 5516369,
      block_time: 1796987668,
      slot: 141304468,
      index: 0,
      fees: "700893",
      size: 12397,
      invalid_before: null,
      invalid_hereafter: "141304999",
      asset_mint_or_burn_count: 1,
      redeemer_count: 2,
      valid_contract: true,
    });
    expect(s.output_amount).toEqual([
      { unit: "lovelace", quantity: String(2086040 + 20067360) },
      { unit: `${POLICY}${MARKET_ID}`, quantity: "1" },
    ]);
    expect(txSummary({ ...tx, plutus_contracts: [{ valid_contract: false }] }).valid_contract).toBe(false);
    expect(txSummary({ ...tx, plutus_contracts: null }).valid_contract).toBe(true);
  });

  it("reads metadata as label / json_metadata pairs, from tx_metadata or a mint history", () => {
    const msg = { msg: ["{\"v\":1}"] };
    expect(txMetadata({ "721": { a: 1 }, "674": msg })).toEqual([
      { label: "674", json_metadata: msg },
      { label: "721", json_metadata: { a: 1 } },
    ]);
    expect(txMetadata([{ key: "674", json: msg }])).toEqual([{ label: "674", json_metadata: msg }]);
    expect(txMetadata(null)).toEqual([]);
  });
});

describe("assets", () => {
  const row = {
    policy_id: POLICY,
    asset_name: MARKET_ID,
    fingerprint: "asset1dqm0d6hz47zkp3r4pttmrzfzcm25p5wy4gz5as",
    minting_txs: [
      { tx_hash: hash("c"), block_time: 300, quantity: "-4" },
      { tx_hash: TX, block_time: 100, quantity: "10" },
      { tx_hash: hash("d"), block_time: 200, quantity: "5" },
    ],
  };

  it("gives the mint history oldest first, burns as positive amounts", () => {
    expect(assetHistory(row)).toEqual([
      { tx_hash: TX, action: "minted", amount: "10", block_time: 100 },
      { tx_hash: hash("d"), action: "minted", amount: "5", block_time: 200 },
      { tx_hash: hash("c"), action: "burned", amount: "4", block_time: 300 },
    ]);
  });

  it("derives supply and first mint from the history", () => {
    expect(assetSummary(row)).toMatchObject({
      asset: `${POLICY}${MARKET_ID}`,
      quantity: "11",
      initial_mint_tx_hash: TX,
      mint_or_burn_count: 3,
      fingerprint: row.fingerprint,
    });
  });
});

describe("chain state", () => {
  it("maps the tip to blocks/latest", () => {
    const b = latestBlock({
      hash: hash("9"),
      epoch_no: 330,
      abs_slot: 141306218,
      epoch_slot: 387818,
      block_height: 5516439,
      block_time: 1796989418,
    });
    expect(b).toMatchObject({ time: 1796989418, height: 5516439, slot: 141306218, epoch: 330, epoch_slot: 387818, hash: hash("9") });
  });

  it("maps epoch_params to Blockfrost's parameters, cost models included", () => {
    const v3 = Array.from({ length: 350 }, (_, i) => i);
    const p = protocolParameters({
      epoch_no: 330,
      min_fee_a: 44,
      min_fee_b: 155381,
      max_tx_size: 16384,
      max_bh_size: 1100,
      key_deposit: "2000000",
      max_tx_ex_mem: 17500000,
      max_tx_ex_steps: 10000000000,
      max_val_size: 5000,
      coins_per_utxo_size: "4310",
      price_mem: 0.0577,
      price_step: 7.21e-5,
      collateral_percent: 150,
      max_collateral_inputs: 3,
      cost_models: { PlutusV1: [1, 2], PlutusV2: [3], PlutusV3: v3 },
      min_fee_ref_script_cost_per_byte: 15,
    });
    expect(p).toMatchObject({
      epoch: 330,
      min_fee_a: 44,
      min_fee_b: 155381,
      max_block_header_size: 1100,
      key_deposit: "2000000",
      max_tx_ex_mem: "17500000",
      max_tx_ex_steps: "10000000000",
      max_val_size: "5000",
      coins_per_utxo_size: "4310",
      coins_per_utxo_word: "4310",
      price_mem: 0.0577,
      price_step: 7.21e-5,
      collateral_percent: 150,
      max_collateral_inputs: 3,
      min_fee_ref_script_cost_per_byte: 15,
    });
    expect(p.cost_models_raw).toEqual({ PlutusV1: [1, 2], PlutusV2: [3], PlutusV3: v3 });
    expect(p.max_block_ex_mem).toBeNull();
  });

  it("serves Plutus scripts as CBOR and native scripts as JSON", () => {
    const plutus = { script_hash: POLICY, type: "plutusV3", bytes: "59115b0101", size: 4446 };
    expect(scriptSummary(plutus)).toEqual({ script_hash: POLICY, type: "plutusV3", serialised_size: 4446 });
    expect(scriptCbor(plutus)).toEqual({ cbor: "59115b0101" });
    expect(scriptJson(plutus)).toEqual({ json: null });
    const native = { hash: POLICY, type: "multisig", bytes: "8200581c", value: { type: "sig", keyHash: "ab" } };
    expect(scriptSummary(native).type).toBe("timelock");
    expect(scriptCbor(native)).toEqual({ cbor: null });
    expect(scriptJson(native)).toEqual({ json: { type: "sig", keyHash: "ab" } });
  });
});

describe("evaluation", () => {
  it("turns Ogmios v6 budgets into Blockfrost's EvaluationResult", () => {
    const answer = {
      jsonrpc: "2.0",
      method: "evaluateTransaction",
      result: [
        { validator: { purpose: "spend", index: 1 }, budget: { memory: 1000, cpu: 2000 } },
        { validator: { purpose: "mint", index: 0 }, budget: { memory: 3, cpu: 4 } },
        { validator: { purpose: "withdraw", index: 0 }, budget: { memory: 5, cpu: 6 } },
        { validator: "publish:2", budget: { memory: 7, cpu: 8 } },
      ],
    };
    expect(blockfrostEvaluation(answer).result).toEqual({
      EvaluationResult: {
        "spend:1": { memory: 1000, steps: 2000 },
        "mint:0": { memory: 3, steps: 4 },
        "withdrawal:0": { memory: 5, steps: 6 },
        "certificate:2": { memory: 7, steps: 8 },
      },
    });
  });

  it("passes a failure through as EvaluationFailure", () => {
    const error = { code: 3010, message: "Some scripts of the transactions terminated with error(s).", data: [] };
    expect(blockfrostEvaluation({ jsonrpc: "2.0", error }).result).toEqual({ EvaluationFailure: error });
  });

  it("turns Mesh's additional UTxOs (Ogmios v5) into Ogmios v6 additionalUtxo", () => {
    const set = [
      [
        { txId: hash("e"), index: 2 },
        { address: MARKET_ADDR, value: { coins: 2000000, [POLICY]: { [MARKET_ID]: 1 } }, datum: "d87980" },
      ],
    ];
    expect(ogmiosAdditionalUtxo(set)).toEqual([
      {
        transaction: { id: hash("e") },
        index: 2,
        address: MARKET_ADDR,
        value: { ada: { lovelace: 2000000 }, [POLICY]: { [MARKET_ID]: 1 } },
        datum: "d87980",
      },
    ]);
    expect(ogmiosAdditionalUtxo(undefined)).toEqual([]);
  });
});

// ---------------------------------------------------------------- routing, with a stand-in Koios

type Seen = { url: string; method: string; headers: Record<string, string>; body: unknown };

function standIn(reply: (url: URL, body: unknown, n: number) => { status: number; body: unknown }, spent: string[] = []) {
  const seen: Seen[] = [];
  const deps: KoiosDeps = {
    fetch: async (url, init) => {
      const raw = init.body;
      const body = typeof raw === "string" ? JSON.parse(raw) : raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
      seen.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body });
      const r = reply(new URL(url), body, seen.length);
      return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status });
    },
    sleep: async () => {},
    spentBy: async () => spent,
  };
  return { deps, seen };
}

const UP = { base: "https://preprod.koios.rest/api/v1", headers: {} };
const q = (s = "") => new URLSearchParams(s);

describe("answering through Koios", () => {
  it("retries a throttled call and sends no Authorization header without a token", async () => {
    const { deps, seen } = standIn((_, __, n) =>
      n === 1 ? { status: 429, body: "slow down" } : { status: 200, body: [{ hash: hash("9"), epoch_no: 330, abs_slot: 5, epoch_slot: 4, block_height: 3, block_time: 2 }] },
    );
    const res = await koiosAnswer(UP, "GET", "blocks/latest", q(), null, deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ time: 2, slot: 5, height: 3 });
    expect(seen).toHaveLength(2);
    expect(seen.every((s) => !Object.keys(s.headers).some((h) => h.toLowerCase() === "authorization"))).toBe(true);
  });

  it("sends the token when one is set", async () => {
    const { deps, seen } = standIn(() => ({ status: 200, body: [] }));
    await koiosAnswer({ ...UP, headers: { authorization: "Bearer t0ken" } }, "GET", `txs/${hash("1")}`, q(), null, deps);
    expect(seen[0].headers.authorization).toBe("Bearer t0ken");
  });

  it("asks for a transaction's bytecode, so inline datums come with their CBOR", async () => {
    // Koios leaves `inline_datum.bytes` null unless `_bytecode` is set.
    const { deps, seen } = standIn(() => ({ status: 200, body: [] }));
    await koiosAnswer(UP, "GET", `txs/${hash("3")}/utxos`, q(), null, deps);
    expect(seen[0].url).toMatch(/\/tx_info$/);
    expect(seen[0].body).toMatchObject({ _tx_hashes: [hash("3")], _scripts: true, _bytecode: true });
  });

  it("answers 404 for a transaction Koios does not know", async () => {
    const { deps } = standIn(() => ({ status: 200, body: [] }));
    expect((await koiosAnswer(UP, "GET", `txs/${hash("2")}/utxos`, q(), null, deps)).status).toBe(404);
    expect((await koiosAnswer(UP, "GET", `txs/${hash("2")}/metadata`, q(), null, deps)).status).toBe(404);
  });

  it("reads an address once per listing, filters by asset, and hides inputs it submitted", async () => {
    const address = "addr_test1wzauvmm9kjz7xc6wcm9th348s6u4wa74rlsu0cqxcmtujfsjs5rss";
    const other = { ...marketUtxo, tx_hash: hash("4"), address, asset_list: [] };
    const mine = { ...marketUtxo, tx_hash: hash("5"), address };
    const { deps, seen } = standIn(
      (url) => (url.pathname.endsWith("submittx") ? { status: 202, body: JSON.stringify(hash("6")) } : { status: 200, body: [other, mine] }),
      [`${hash("4")}#0`],
    );
    const page1 = (await (await koiosAnswer(UP, "GET", `addresses/${address}/utxos`, q("page=1"), null, deps)).json()) as unknown[];
    const page2 = (await (await koiosAnswer(UP, "GET", `addresses/${address}/utxos`, q("page=2"), null, deps)).json()) as unknown[];
    expect([page1.length, page2.length]).toEqual([2, 0]);
    expect(seen.filter((s) => s.url.includes("address_utxos"))).toHaveLength(1);
    expect(seen[0].body).toEqual({ _addresses: [address], _extended: true });

    const byAsset = await koiosAnswer(UP, "GET", `addresses/${address}/utxos/${POLICY}${MARKET_ID}`, q(), null, deps);
    expect(((await byAsset.json()) as { tx_hash: string }[]).map((u) => u.tx_hash)).toEqual([hash("5")]);

    const submitted = await koiosAnswer(UP, "POST", "tx/submit", q(), Uint8Array.from([0x84, 0xa4]), deps);
    expect(await submitted.json()).toBe(hash("6"));
    const after = await koiosAnswer(UP, "GET", `addresses/${address}/utxos`, q(), null, deps);
    expect(((await after.json()) as { tx_hash: string }[]).map((u) => u.tx_hash)).toEqual([hash("5")]);
  });

  it("re-sends a submission that never reached a node, and reports a refusal as 400", async () => {
    const { deps, seen } = standIn((_, __, n) =>
      n === 1
        ? { status: 400, body: { tag: "TxSubmitFail", contents: { tag: "TxCmdTxSubmitConnectionError" } } }
        : { status: 202, body: JSON.stringify(hash("7")) },
    );
    const ok = await koiosAnswer(UP, "POST", "tx/submit", q(), Uint8Array.from([0x84, 0xa4, 0x00]), deps);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toBe(hash("7"));
    expect(seen).toHaveLength(2);
    expect(seen[1].headers["content-type"]).toBe("application/cbor");
    expect(seen[1].body).toEqual(Uint8Array.from([0x84, 0xa4, 0x00]));

    const refused = standIn(() => ({ status: 400, body: { tag: "TxSubmitFail", contents: "BadInputsUTxO" } }));
    const res = await koiosAnswer(UP, "POST", "tx/submit", q(), new TextEncoder().encode("84a400"), refused.deps);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("BadInputsUTxO");
    expect(refused.seen[0].body).toEqual(Uint8Array.from([0x84, 0xa4, 0x00]));
  });

  it("evaluates through Koios's Ogmios endpoint", async () => {
    const { deps, seen } = standIn(() => ({
      status: 200,
      body: { jsonrpc: "2.0", result: [{ validator: { purpose: "spend", index: 0 }, budget: { memory: 10, cpu: 20 } }] },
    }));
    const body = new TextEncoder().encode(JSON.stringify({ cbor: "84a400", additionalUtxoSet: [] }));
    const res = await koiosAnswer(UP, "POST", "utils/txs/evaluate/utxos", q(), body, deps);
    expect(((await res.json()) as { result: unknown }).result).toEqual({ EvaluationResult: { "spend:0": { memory: 10, steps: 20 } } });
    expect(seen[0].url).toMatch(/\/ogmios$/);
    expect(seen[0].body).toMatchObject({ jsonrpc: "2.0", method: "evaluateTransaction", params: { transaction: { cbor: "84a400" } } });
  });

  it("serves a mint's question document from the mint history without another call", async () => {
    const unit = `${POLICY}${"ee".repeat(28)}`;
    const msg = { msg: ["{\"v\":1}"] };
    const { deps, seen } = standIn(() => ({
      status: 200,
      body: [{ policy_id: POLICY, asset_name: "ee".repeat(28), minting_txs: [{ tx_hash: hash("8"), block_time: 1, quantity: "1", metadata: [{ key: "674", json: msg }] }] }],
    }));
    const history = await koiosAnswer(UP, "GET", `assets/${unit}/history`, q("page=1"), null, deps);
    expect(await history.json()).toEqual([{ tx_hash: hash("8"), action: "minted", amount: "1", block_time: 1 }]);
    const meta = await koiosAnswer(UP, "GET", `txs/${hash("8")}/metadata`, q(), null, deps);
    expect(await meta.json()).toEqual([{ label: "674", json_metadata: msg }]);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toContain(`asset_history?_asset_policy=${POLICY}&_asset_name=${"ee".repeat(28)}`);
  });

  it("reads the latest parameters for the tip's epoch", async () => {
    const { deps, seen } = standIn((url) =>
      url.pathname.endsWith("/tip")
        ? { status: 200, body: [{ hash: hash("9"), epoch_no: 331, abs_slot: 1, epoch_slot: 1, block_time: 1 }] }
        : { status: 200, body: [{ epoch_no: 331, coins_per_utxo_size: "4310", cost_models: { PlutusV3: [1] } }] },
    );
    const res = await koiosAnswer(UP, "GET", "epochs/latest/parameters", q(), null, deps);
    expect(await res.json()).toMatchObject({ epoch: 331, coins_per_utxo_size: "4310", cost_models_raw: { PlutusV3: [1] } });
    expect(seen[1].url).toMatch(/epoch_params\?_epoch_no=331$/);
  });

  it("refuses what it does not translate, and reports Koios failures as 502", async () => {
    const { deps } = standIn(() => ({ status: 503, body: "down" }));
    expect((await koiosAnswer(UP, "GET", "genesis", q(), null, deps)).status).toBe(501);
    expect((await koiosAnswer(UP, "GET", `scripts/${"12".repeat(28)}`, q(), null, deps)).status).toBe(502);
  });

  it("drives Mesh's BlockfrostProvider in process through an axios-shaped client", async () => {
    const { deps } = standIn(() => ({ status: 200, body: [{ script_hash: "34".repeat(28), type: "plutusV3", bytes: "4e4d01", size: 3 }] }));
    const client = koiosAxios(UP, deps);
    expect(await client.get(`/scripts/${"34".repeat(28)}/cbor`)).toEqual({ status: 200, data: { cbor: "4e4d01" } });
    expect((await client.get("blocks/9")).status).toBe(501);
  });
});
