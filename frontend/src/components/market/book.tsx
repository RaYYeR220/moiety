"use client";

import type { OrderRef } from "moiety-off-chain";

import { bests, ownedBy } from "@/lib/chain/book";
import type { MarketView } from "@/lib/chain/read";
import { ada, count, prob, utc } from "@/lib/format";
import { crosses, minBig, surplusPerSet, toProb } from "@/lib/math";

import { useTx, useWallet } from "../app/providers";
import { Half } from "../ui";
import { isLovelace } from "./bits";

type Row = { key: string; price: bigint; size: bigint; kind: "Bid" | "Ask"; implied: boolean; order: OrderRef | null };

function Ladder({ market, side }: { market: MarketView; side: "Yes" | "No" }) {
  const { book } = market;
  const unit = market.ref.datum.unit;
  const lovelace = isLovelace(market);
  const w = useWallet();
  const tx = useTx();
  const bids = side === "Yes" ? book.yesBids : book.noBids;
  const asks = side === "Yes" ? book.yesAsks : book.noAsks;
  // The other side's bids are this side's asks through a mint-match.
  const opposite = side === "Yes" ? book.noBids : book.yesBids;

  const askRows: Row[] = [
    ...asks.filter((o) => o.available > 0n).map((o) => ({ key: `${o.ref.txHash}#${o.ref.outputIndex}`, price: o.datum.price, size: o.available, kind: "Ask" as const, implied: false, order: o })),
    ...opposite
      .filter((o) => o.available > 0n)
      .map((o) => ({
        key: `m${o.ref.txHash}#${o.ref.outputIndex}`,
        price: unit - o.datum.price,
        size: o.available,
        kind: "Ask" as const,
        implied: true,
        order: null,
      })),
  ]
    .sort((a, b) => (a.price === b.price ? 0 : a.price > b.price ? -1 : 1))
    .slice(-6);
  const bidRows: Row[] = bids
    .filter((o) => o.available > 0n)
    .map((o) => ({ key: `${o.ref.txHash}#${o.ref.outputIndex}`, price: o.datum.price, size: o.available, kind: "Bid" as const, implied: false, order: o }))
    .slice(0, 6);
  // With a unit of exactly 1 ada the fraction is the ada price: no second column.
  const showAmount = !(lovelace && unit === 1_000_000n);
  const max = [...askRows, ...bidRows].reduce((m, r) => (r.size > m ? r.size : m), 1n);

  const row = (r: Row) => {
    const mine = r.order !== null && ownedBy(r.order, w.wallet?.keyHash);
    const width = `${Math.max(3, Math.round((Number(r.size) / Number(max)) * 100))}%`;
    return (
      <div key={r.key} className={`lrow ${r.kind === "Bid" ? "bid" : "ask"}${r.implied ? " implied" : ""}`}>
        <span className="bar" style={{ width }} aria-hidden="true" />
        <span className="num p">{prob(toProb(r.price, unit))}</span>
        {showAmount && <span className="num a">{lovelace ? `${ada(r.price, 4)} ₳` : r.price.toString()}</span>}
        <span className="num s">{count(r.size)}</span>
        <span className="t">
          {r.implied ? (
            <span className="tag" title={`A ${side === "Yes" ? "NO" : "YES"} bid at ${prob(1 - toProb(r.price, unit))}: buy here by bidding and matching`}>
              via mint
            </span>
          ) : mine ? (
            <button
              type="button"
              className="pill xs danger"
              onClick={() => void tx.run(`Cancel ${r.kind.toLowerCase()} ${prob(toProb(r.price, unit))}`, (m) => m.cancel(r.order!.ref))}
            >
              Cancel
            </button>
          ) : null}
        </span>
      </div>
    );
  };

  return (
    <div className={`ladder${showAmount ? "" : " compact"}`}>
      <div className="ladder-head">
        <span className="side">
          <Half side={side === "Yes" ? "yes" : "no"} size={12} />
          {side === "Yes" ? "YES" : "NO"}
        </span>
        <span className="cols">
          <span>price</span>
          <span>size</span>
        </span>
      </div>
      <div className="asks">{askRows.length ? askRows.map(row) : <p className="none">No asks</p>}</div>
      <div className="spread" aria-hidden="true" />
      <div className="bids">{bidRows.length ? bidRows.map(row) : <p className="none">No bids</p>}</div>
    </div>
  );
}

export function OrderBook({ market }: { market: MarketView }) {
  return (
    <section className="panel" aria-labelledby="book-h">
      <div className="panel-head">
        <h2 id="book-h">Order book</h2>
        <span className="sub">Asks above, bids below · resting orders are UTxOs anyone can fill</span>
      </div>
      <div className="ladders">
        <Ladder market={market} side="Yes" />
        <Ladder market={market} side="No" />
      </div>
      <p className="hint">
        <span className="tag">via mint</span> rows are the other side&apos;s bids: a NO bid at q buys YES at 1 − q once a YES bid meets it and
        anyone mints the pair.
      </p>
    </section>
  );
}

/** The mint-match zone: a YES bid and a NO bid that add up to a unit or more. */
export function MatchZone({ market, paused }: { market: MarketView; paused: boolean | null }) {
  const tx = useTx();
  const w = useWallet();
  const unit = market.ref.datum.unit;
  const lovelace = isLovelace(market);
  const { yesBid, noBid } = bests(market.book);
  const p = yesBid?.datum.price ?? null;
  const q = noBid?.datum.price ?? null;
  const open = market.phase === "open";
  const fmt = (v: bigint) => (lovelace ? `${ada(v, 6)} ₳` : `${v} units`);

  if (p === null || q === null) {
    return (
      <section className="panel matchzone idle" aria-labelledby="match-h">
        <div className="panel-head">
          <h2 id="match-h">Mint-match</h2>
          <span className="sub">Two bids make a market</span>
        </div>
        <p className="ink2">
          When the best YES bid and the best NO bid add up to {lovelace ? `${ada(unit)} ₳` : "one unit"} or more, anyone can mint fresh
          complete sets into both bids and keep the difference. {p === null ? "There is no YES bid yet." : "There is no NO bid yet."}
        </p>
      </section>
    );
  }

  const sum = p + q;
  const can = crosses(p, q, unit);
  const k = minBig(yesBid!.available, noBid!.available);
  const surplus = surplusPerSet(p, q, unit);
  const reason = !open
    ? "Matching mints shares, which the shares policy allows only before the market closes."
    : paused
      ? "The protocol is paused (Settings): no new shares until it is unpaused. Fills, cancels and redemptions still work."
      : k === 0n
        ? "One of the bids cannot pay for another share."
        : !w.wallet
          ? "Connect a wallet to match: you pay the fee and keep the surplus."
          : null;

  return (
    <section className={`panel matchzone${can ? " live" : ""}`} aria-labelledby="match-h">
      <div className="panel-head">
        <h2 id="match-h">Mint-match</h2>
        <span className={`tag${can ? " lit" : ""}`}>{can ? "Crosses" : "Spread"}</span>
      </div>
      <p className="equation num">
        <span>
          <Half side="yes" size={11} /> YES bid <b>{prob(toProb(p, unit))}</b>
        </span>
        <span className="op">+</span>
        <span>
          <Half side="no" size={11} /> NO bid <b>{prob(toProb(q, unit))}</b>
        </span>
        <span className="op">=</span>
        <span>
          <b>{prob(toProb(sum, unit))}</b> {can ? "≥" : "<"} 1
        </span>
      </p>
      {can ? (
        <>
          <p className="ink2">
            Mint {count(k)} complete {k === 1n ? "set" : "sets"}: {fmt(k * unit)} goes into a vault, the YES bid receives {count(k)} YES,
            the NO bid {count(k)} NO, each at its own price. Whoever submits it keeps{" "}
            <b className="accent num">{fmt(k * surplus)}</b> ({fmt(surplus)} a set). No batcher, no keeper: the button is open to anyone.
          </p>
          <div className="row-actions">
            <button
              type="button"
              className="pill go"
              disabled={reason !== null}
              onClick={() => void tx.run(`Match ${count(k)} sets`, (m) => m.matchBids(yesBid!.ref, noBid!.ref, k))}
            >
              Match {count(k)} {k === 1n ? "set" : "sets"}
            </button>
            {reason && <span className="hint">{reason}</span>}
          </div>
        </>
      ) : (
        <p className="ink2">
          {prob(toProb(unit - sum, unit))} short of a match. A YES bid at {prob(toProb(unit - q, unit))} or a NO bid at{" "}
          {prob(toProb(unit - p, unit))} would cross, and anyone could mint the pair.
        </p>
      )}
      {(yesBid!.datum.expires < market.ref.datum.closeTime || noBid!.datum.expires < market.ref.datum.closeTime) && (
        <p className="hint">
          Bids expire: YES at {utc(yesBid!.datum.expires)}, NO at {utc(noBid!.datum.expires)}.
        </p>
      )}
    </section>
  );
}
