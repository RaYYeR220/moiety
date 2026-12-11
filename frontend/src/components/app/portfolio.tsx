"use client";

import Link from "next/link";

import { ownedBy } from "@/lib/chain/book";
import type { MarketView } from "@/lib/chain/read";
import { ada, count, prob, short, utc } from "@/lib/format";
import { mergeable, scenarios, toProb } from "@/lib/math";

import { ChainGate, isLovelace, OUTCOME_LABEL, PhaseTag } from "../market/bits";
import { titleOf, useQuestion } from "../market/hooks";
import { Half } from "../ui";
import { useConfig, useNow, useProtocol, useTx, useWallet } from "./providers";

function MarketTitle({ market }: { market: MarketView }) {
  const q = useQuestion(market.ref);
  return (
    <Link href={`/markets/${market.id}`} className="ptitle">
      {titleOf(q, market.id)}
    </Link>
  );
}

function PositionRow({ market, yes, no }: { market: MarketView; yes: bigint; no: bigint }) {
  const tx = useTx();
  const d = market.ref.datum;
  const lovelace = isLovelace(market);
  const fmt = (v: bigint) => (lovelace ? `${ada(v, 2)} ₳` : `${v}`);
  const s = scenarios({ unit: d.unit, feeBps: d.feeBps }, yes, no);
  const merge = mergeable(yes, no);
  return (
    <div className="prow">
      <div className="pmain">
        <MarketTitle market={market} />
        <PhaseTag market={market} />
      </div>
      <div className="pcells">
        <span>
          <Half side="yes" size={11} /> <span className="num">{count(yes)}</span>
        </span>
        <span>
          <Half side="no" size={11} /> <span className="num">{count(no)}</span>
        </span>
        <span className="muted small num">
          YES {fmt(s.YesWins)} · NO {fmt(s.NoWins)}
        </span>
      </div>
      <div className="pact">
        {market.settlement !== null ? (
          <button type="button" className="pill go sm" onClick={() => void tx.run("Redeem shares", (m) => m.redeem(market.id))}>
            {market.settlement === "Invalid" ? `Refund ${fmt(s.Invalid)}` : `Redeem ${fmt(s[market.settlement])}`}
          </button>
        ) : merge > 0n ? (
          <button type="button" className="pill sm" onClick={() => void tx.run(`Merge ${count(merge)} sets`, (m) => m.burnSets(market.id, merge))}>
            Merge {count(merge)} → {fmt(merge * d.unit)}
          </button>
        ) : (
          <Link className="pill sm" href={`/markets/${market.id}`}>
            Trade
          </Link>
        )}
      </div>
    </div>
  );
}

export function Portfolio() {
  const config = useConfig();
  const w = useWallet();
  const tx = useTx();
  const { state } = useProtocol();
  const now = useNow(5000);
  const byId = new Map((state?.markets ?? []).map((m) => [m.id, m]));
  const positions = (w.holdings?.positions ?? []).filter((p) => (p.yes > 0n || p.no > 0n) && byId.has(p.market));
  const orders = (state?.orders ?? []).filter((o) => ownedBy(o, w.wallet?.keyHash));
  const claims = (state?.markets ?? []).flatMap((m) =>
    m.assertions
      .filter(
        (a) =>
          a.datum.proposer === w.wallet?.address ||
          (a.datum.status.kind === "Disputed" && (a.datum.status as { disputer: string }).disputer === w.wallet?.address),
      )
      .map((a) => ({ market: m, a })),
  );

  return (
    <div className="page">
      <div className="wrap">
        <div className="page-head">
          <div>
            <h1>Portfolio</h1>
            <p>Your shares, your resting orders and your bonded claims on {config.networkLabel}, read from chain.</p>
          </div>
          {w.holdings && (
            <div className="stat">
              <span className="label">Wallet balance</span>
              <span className="value">{ada(w.holdings.lovelace, 2)} ₳</span>
            </div>
          )}
        </div>
        <ChainGate>
          {!w.wallet ? (
            <div className="empty">
              <Half side="set" size={28} />
              <h2>Connect a wallet</h2>
              <p className="muted">Use a CIP-30 wallet set to {config.networkLabel}, or the demo wallet from the Connect menu.</p>
            </div>
          ) : (
            <div className="pstack">
              <section className="panel" aria-labelledby="sh-h">
                <div className="panel-head">
                  <h2 id="sh-h">Shares</h2>
                  <span className="sub">Value if YES wins · if NO wins, after the fee</span>
                </div>
                {positions.length === 0 ? (
                  <p className="muted small">
                    No shares yet. <Link href="/markets" className="ul">Find a market</Link> and buy a side, or mint complete sets.
                  </p>
                ) : (
                  positions.map((p) => <PositionRow key={p.market} market={byId.get(p.market)!} yes={p.yes} no={p.no} />)
                )}
              </section>

              <section className="panel" aria-labelledby="or-h">
                <div className="panel-head">
                  <h2 id="or-h">Orders</h2>
                  <span className="sub">Each order is a UTxO you can take back any time</span>
                </div>
                {orders.length === 0 ? (
                  <p className="muted small">No resting orders.</p>
                ) : (
                  orders.map((o) => {
                    const m = byId.get(o.datum.market);
                    const unit = m?.ref.datum.unit ?? 1n;
                    const expired = o.datum.expires <= now;
                    return (
                      <div key={`${o.ref.txHash}#${o.ref.outputIndex}`} className="prow">
                        <div className="pmain">
                          {m ? <MarketTitle market={m} /> : <span className="mono">{short(o.datum.market, 10, 6)}</span>}
                          {expired && <span className="tag warn">expired</span>}
                        </div>
                        <div className="pcells">
                          <span>
                            <Half side={o.datum.side === "Yes" ? "yes" : "no"} size={11} /> {o.datum.kind} {o.datum.side === "Yes" ? "YES" : "NO"}
                          </span>
                          <span className="num">{prob(toProb(o.datum.price, unit))}</span>
                          <span className="num muted small">
                            {o.datum.kind === "Bid" ? `${count(o.available)} open · ${count(o.shares)} filled` : `${count(o.shares)} open`} · until{" "}
                            {utc(o.datum.expires)}
                          </span>
                        </div>
                        <div className="pact">
                          <button type="button" className="pill sm danger" onClick={() => void tx.run("Cancel order", (mo) => mo.cancel(o.ref))}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </section>

              <section className="panel" aria-labelledby="cl-h">
                <div className="panel-head">
                  <h2 id="cl-h">Claims and disputes</h2>
                  <span className="sub">Your bonds in the optimistic resolver</span>
                </div>
                {claims.length === 0 ? (
                  <p className="muted small">No open claims.</p>
                ) : (
                  claims.map(({ market, a }) => {
                    const settled = market.ref.datum.outcome !== null || now > market.ref.datum.resolveDeadline;
                    const pending = a.datum.status.kind === "Pending";
                    return (
                      <div key={`${a.ref.txHash}#${a.ref.outputIndex}`} className="prow">
                        <div className="pmain">
                          <MarketTitle market={market} />
                          <span className="tag">{pending ? "undisputed" : "disputed"}</span>
                        </div>
                        <div className="pcells">
                          <span>Claims {OUTCOME_LABEL[a.datum.outcome]}</span>
                          <span className="num">{ada(a.held)} ₳ bonded</span>
                          <span className="muted small">{pending ? `liveness ends ${utc(a.datum.livenessEnd)}` : "in court"}</span>
                        </div>
                        <div className="pact">
                          {settled ? (
                            <button type="button" className="pill sm" onClick={() => void tx.run("Withdraw the claim", (m) => m.withdrawAssertion(a.ref))}>
                              Withdraw
                            </button>
                          ) : pending && now > a.datum.livenessEnd ? (
                            <button type="button" className="pill go sm" onClick={() => void tx.run("Finalize the claim", (m) => m.finalize(a.ref))}>
                              Finalize
                            </button>
                          ) : (
                            <Link className="pill sm" href={`/markets/${market.id}`}>
                              Follow
                            </Link>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </section>
            </div>
          )}
        </ChainGate>
      </div>
    </div>
  );
}
