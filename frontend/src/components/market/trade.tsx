"use client";

import { useMemo, useState } from "react";

import { bests, ownedBy } from "@/lib/chain/book";
import type { MarketView } from "@/lib/chain/read";
import { ada, count, parseCount, prob, utc } from "@/lib/format";
import { cost, fromProb, mergeable, minBig, scenarios, toProb } from "@/lib/math";

import { useTx, useWallet } from "../app/providers";
import { Half } from "../ui";
import { isLovelace, OUTCOME_LABEL } from "./bits";

const WEEK = 7 * 24 * 3600_000;

type Mode = "buy" | "sell" | "sets";
type Side = "Yes" | "No";

export function TradePanel({ market, now, paused }: { market: MarketView; now: number; paused: boolean | null }) {
  const w = useWallet();
  const tx = useTx();
  const [mode, setMode] = useState<Mode>("buy");
  const [side, setSide] = useState<Side>("Yes");
  const [qtyText, setQty] = useState("10");
  const [priceText, setPrice] = useState("");
  const d = market.ref.datum;
  const unit = d.unit;
  const lovelace = isLovelace(market);
  const fmt = (v: bigint) => (lovelace ? `${ada(v, 6)} ₳` : `${v} units`);
  const best = bests(market.book);
  const held = w.holdings?.positions.find((p) => p.market === market.id) ?? { yes: 0n, no: 0n };
  const heldSide = side === "Yes" ? held.yes : held.no;

  const qty = parseCount(qtyText);
  const bestAsk = side === "Yes" ? best.yesAsk : best.noAsk;
  const bestBid = side === "Yes" ? best.yesBid : best.noBid;
  const defaultPrice = mode === "buy" ? (bestAsk?.datum.price ?? bestBid?.datum.price ?? unit / 2n) : (bestBid?.datum.price ?? bestAsk?.datum.price ?? unit / 2n);
  const priceProb = priceText.trim() === "" ? toProb(defaultPrice, unit) : Number(priceText);
  const price = fromProb(priceProb, unit);

  const unresolved = d.outcome === null && now <= d.resolveDeadline;
  const open = market.phase === "open";

  const plan = useMemo(() => {
    if (mode === "sets" || qty === null || qty <= 0n || price === null) return null;
    if (mode === "buy") {
      if (bestAsk && price >= bestAsk.datum.price && !ownedBy(bestAsk, w.wallet?.keyHash)) {
        const k = minBig(qty, bestAsk.available);
        return { kind: "fill" as const, order: bestAsk, k, at: bestAsk.datum.price, total: cost(k, bestAsk.datum.price) };
      }
      return { kind: "bid" as const, k: qty, at: price, total: cost(qty, price) };
    }
    if (bestBid && price <= bestBid.datum.price && !ownedBy(bestBid, w.wallet?.keyHash)) {
      const k = minBig(qty, bestBid.available);
      return { kind: "fill" as const, order: bestBid, k, at: bestBid.datum.price, total: cost(k, bestBid.datum.price) };
    }
    return { kind: "ask" as const, k: qty, at: price, total: cost(qty, price) };
  }, [mode, qty, price, bestAsk, bestBid, w.wallet?.keyHash]);

  const sideLabel = side === "Yes" ? "YES" : "NO";
  let refusal: string | null = null;
  if (!w.wallet) refusal = "Connect a wallet to trade.";
  else if (!unresolved) refusal = "The book closes at resolution or at the resolve deadline: no fills after a known outcome.";
  else if (qty === null || qty <= 0n) refusal = "Enter a whole number of shares.";
  else if (mode !== "sets" && price === null) refusal = "Price must be between 0 and 1.";
  else if (mode === "sell" && heldSide < (plan?.k ?? qty)) refusal = `You hold ${count(heldSide)} ${sideLabel}.`;

  const expires = Math.min(now + WEEK, d.resolveDeadline);

  const submit = () => {
    if (!plan || qty === null || price === null) return;
    if (plan.kind === "fill") {
      const verb = mode === "buy" ? "Buy" : "Sell";
      void tx.run(`${verb} ${count(plan.k)} ${sideLabel} at ${prob(toProb(plan.at, unit))}`, (m) => m.fill(plan.order.ref, plan.k));
    } else {
      const kind = plan.kind === "bid" ? "Bid" : "Ask";
      void tx.run(`${kind} ${count(qty)} ${sideLabel} at ${prob(priceProb)}`, (m) =>
        m.placeOrder({ market: market.id, side, kind, price, quantity: qty, expires }),
      );
    }
  };

  // Complete sets.
  const k = qty ?? 0n;
  const canMerge = mergeable(held.yes, held.no);
  let mintRefusal: string | null = null;
  if (!w.wallet) mintRefusal = "Connect a wallet.";
  else if (!open) mintRefusal = "Minting refused after close: the shares policy mints only in a transaction that ends by close_time.";
  else if (paused) mintRefusal = "Minting refused while the protocol is paused (Settings). Burning, fills and redemptions still work.";
  else if (k <= 0n) mintRefusal = "Enter a number of sets.";
  let burnRefusal: string | null = null;
  if (!w.wallet) burnRefusal = "Connect a wallet.";
  else if (d.outcome !== null) burnRefusal = "The market is resolved: redeem instead.";
  else if (k <= 0n) burnRefusal = "Enter a number of sets.";
  else if (canMerge < k) burnRefusal = `You hold ${count(canMerge)} complete ${canMerge === 1n ? "set" : "sets"}.`;

  return (
    <section className="panel trade" aria-labelledby="trade-h">
      <h2 id="trade-h" className="sr">
        Trade
      </h2>
      <div className="seg full" role="group" aria-label="Action">
        {(["buy", "sell", "sets"] as Mode[]).map((m) => (
          <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
            {m === "buy" ? "Buy" : m === "sell" ? "Sell" : "Sets"}
          </button>
        ))}
      </div>

      {mode !== "sets" && (
        <>
          <div className="seg full sides" role="group" aria-label="Side">
            {(["Yes", "No"] as Side[]).map((s) => (
              <button key={s} type="button" aria-pressed={side === s} onClick={() => setSide(s)}>
                <Half side={s === "Yes" ? "yes" : "no"} size={11} />
                {s === "Yes" ? "YES" : "NO"}
                <span className="num muted">
                  {(() => {
                    const o = mode === "buy" ? (s === "Yes" ? best.yesAsk : best.noAsk) : s === "Yes" ? best.yesBid : best.noBid;
                    return o ? prob(toProb(o.datum.price, unit)) : "–";
                  })()}
                </span>
              </button>
            ))}
          </div>
          <div className="grid2">
            <div className="field">
              <label htmlFor="qty">Shares</label>
              <input id="qty" className="input num" inputMode="numeric" value={qtyText} onChange={(e) => setQty(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="price">{mode === "buy" ? "Limit price" : "Lowest price"}</label>
              <div className="input-affix">
                <input
                  id="price"
                  className="input num"
                  inputMode="decimal"
                  placeholder={prob(toProb(defaultPrice, unit))}
                  value={priceText}
                  onChange={(e) => setPrice(e.target.value)}
                />
                <span className="affix">of {lovelace ? `${ada(unit)} ₳` : "1"}</span>
              </div>
            </div>
          </div>
          {plan && (
            <div className="summary">
              {plan.kind === "fill" ? (
                <p>
                  {mode === "buy" ? "Fills the best ask" : "Fills the best bid"}: {count(plan.k)} {sideLabel} at{" "}
                  <b className="num">{prob(toProb(plan.at, unit))}</b>
                  {plan.k < (qty ?? 0n) && <span className="muted"> (all it holds)</span>}.{" "}
                  {mode === "buy" ? "You pay" : "You receive"} <b className="num">{fmt(plan.total)}</b>.
                </p>
              ) : (
                <p>
                  {plan.kind === "bid" ? "Rests a bid" : "Rests an ask"} for {count(plan.k)} {sideLabel} at{" "}
                  <b className="num">{prob(toProb(plan.at, unit))}</b>, locking{" "}
                  <b className="num">{plan.kind === "bid" ? fmt(plan.total) : `${count(plan.k)} ${sideLabel}`}</b>
                  {plan.kind === "bid" && lovelace ? " plus the order's minimum ada, returned with it" : ""}. Anyone can fill it until{" "}
                  {utc(expires)}; you can cancel it any time.
                </p>
              )}
            </div>
          )}
          <button type="button" className="pill go wide" disabled={refusal !== null || !plan} onClick={submit}>
            {plan
              ? plan.kind === "fill"
                ? `${mode === "buy" ? "Buy" : "Sell"} ${count(plan.k)} ${sideLabel}`
                : `${plan.kind === "bid" ? "Place bid" : "Place ask"}`
              : "Trade"}
          </button>
          {refusal && <p className="hint refused">{refusal}</p>}
        </>
      )}

      {mode === "sets" && (
        <>
          <p className="ink2 small">
            One complete set is one YES and one NO, backed by {lovelace ? `${ada(unit)} ₳` : "one unit"} in a vault. Mint while the market
            trades; burn a set back for its unit any time before resolution.
          </p>
          <div className="field">
            <label htmlFor="sets">Sets</label>
            <input id="sets" className="input num" inputMode="numeric" value={qtyText} onChange={(e) => setQty(e.target.value)} />
          </div>
          <div className="grid2">
            <button
              type="button"
              className="pill go"
              disabled={mintRefusal !== null}
              onClick={() => void tx.run(`Mint ${count(k)} sets`, (m) => m.mintSets(market.id, k))}
            >
              Mint · lock {fmt(k * unit)}
            </button>
            <button
              type="button"
              className="pill"
              disabled={burnRefusal !== null}
              onClick={() => void tx.run(`Burn ${count(k)} sets`, (m) => m.burnSets(market.id, k))}
            >
              Burn · get {fmt(k * unit)}
            </button>
          </div>
          {mintRefusal && <p className="hint refused">Mint: {mintRefusal}</p>}
          {burnRefusal && w.wallet && <p className="hint refused">Burn: {burnRefusal}</p>}
        </>
      )}
    </section>
  );
}

export function PositionPanel({ market, now }: { market: MarketView; now: number }) {
  const w = useWallet();
  const tx = useTx();
  const d = market.ref.datum;
  const lovelace = isLovelace(market);
  const fmt = (v: bigint) => (lovelace ? `${ada(v, 6)} ₳` : `${v} units`);
  const held = w.holdings?.positions.find((p) => p.market === market.id) ?? { yes: 0n, no: 0n };
  const mine = (market.book.yesBids.length + market.book.yesAsks.length + market.book.noBids.length + market.book.noAsks.length) > 0;
  const s = scenarios({ unit: d.unit, feeBps: d.feeBps }, held.yes, held.no);
  const settled = market.settlement;
  const merge = mergeable(held.yes, held.no);
  const swept = now > d.claimDeadline;

  if (!w.wallet) {
    return (
      <section className="panel tight" aria-labelledby="pos-h">
        <h2 id="pos-h">Your position</h2>
        <p className="muted small">Connect a wallet to see your shares and orders on this market.</p>
      </section>
    );
  }

  return (
    <section className="panel tight" aria-labelledby="pos-h">
      <div className="panel-head">
        <h2 id="pos-h">Your position</h2>
        {!w.holdings && <span className="sub">reading…</span>}
      </div>
      <div className="holding">
        <span>
          <Half side="yes" size={12} /> <span className="num big">{count(held.yes)}</span> YES
        </span>
        <span>
          <Half side="no" size={12} /> <span className="num big">{count(held.no)}</span> NO
        </span>
      </div>
      {(held.yes > 0n || held.no > 0n) && (
        <dl className="kv small scen">
          {(["YesWins", "NoWins", "Invalid"] as const).map((o) => (
            <div key={o} className={`scenrow${settled === o ? " now" : ""}`}>
              <dt>If {OUTCOME_LABEL[o]}</dt>
              <dd className="num">{fmt(s[o])}</dd>
            </div>
          ))}
        </dl>
      )}
      {settled === null && merge > 0n && (
        <button type="button" className="pill sm wide" onClick={() => void tx.run(`Merge ${count(merge)} sets`, (m) => m.burnSets(market.id, merge))}>
          Merge {count(merge)} {merge === 1n ? "set" : "sets"} back to {fmt(merge * d.unit)}
        </button>
      )}
      {settled !== null && (held.yes > 0n || held.no > 0n) && (
        <>
          <button
            type="button"
            className="pill go wide"
            onClick={() => void tx.run(settled === "Invalid" ? "Refund shares" : "Redeem shares", (m) => m.redeem(market.id))}
          >
            {settled === "Invalid" ? `Refund · ${fmt(s.Invalid)}` : `Redeem · ${fmt(s[settled])}`}
          </button>
          <p className="hint">
            {settled === "Invalid"
              ? "Invalid: every share pays half a unit, with no fee."
              : `Winning shares pay one unit less the ${d.feeBps / 100}% fee; losing shares burn for nothing.`}
            {swept && " The claim window has ended: unswept vaults still pay out until someone sweeps them."}
          </p>
        </>
      )}
      <MyOrders market={market} hasBook={mine} />
    </section>
  );
}

function MyOrders({ market, hasBook }: { market: MarketView; hasBook: boolean }) {
  const w = useWallet();
  const tx = useTx();
  if (!hasBook) return null;
  const unit = market.ref.datum.unit;
  const all = [...market.book.yesBids, ...market.book.yesAsks, ...market.book.noBids, ...market.book.noAsks].filter((o) =>
    ownedBy(o, w.wallet?.keyHash),
  );
  if (all.length === 0) return null;
  return (
    <div className="myorders">
      <h3>Your orders</h3>
      {all.map((o) => (
        <div key={`${o.ref.txHash}#${o.ref.outputIndex}`} className="orow">
          <span>
            <Half side={o.datum.side === "Yes" ? "yes" : "no"} size={10} /> {o.datum.kind} {o.datum.side === "Yes" ? "YES" : "NO"}
          </span>
          <span className="num">{prob(toProb(o.datum.price, unit))}</span>
          <span className="num muted">
            {o.datum.kind === "Bid" ? `${count(o.available)} left` : `${count(o.shares)} left`}
            {o.datum.kind === "Bid" && o.shares > 0n ? ` · ${count(o.shares)} got` : ""}
          </span>
          <button type="button" className="pill xs danger" onClick={() => void tx.run("Cancel order", (m) => m.cancel(o.ref))}>
            Cancel
          </button>
        </div>
      ))}
    </div>
  );
}
