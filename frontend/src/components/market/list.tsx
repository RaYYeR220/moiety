"use client";

import Link from "next/link";

import { bests } from "@/lib/chain/book";
import type { MarketView } from "@/lib/chain/read";
import { ada, duration, utc } from "@/lib/format";

import { useConfig, useNow, useProtocol } from "../app/providers";
import { Half, Skeleton } from "../ui";
import { ChainGate, isLovelace, PhaseTag, Price } from "./bits";
import { titleOf, useQuestion } from "./hooks";

function Deadline({ market }: { market: MarketView }) {
  const now = useNow(1000);
  const d = market.ref.datum;
  const [label, at] =
    market.phase === "open"
      ? ["Closes", d.closeTime]
      : market.phase === "closed"
        ? ["Resolve by", d.resolveDeadline]
        : now < d.claimDeadline
          ? ["Claims until", d.claimDeadline]
          : ["Claim window ended", d.claimDeadline];
  return (
    <span className="deadline">
      <span className="muted small">{label}</span>
      <span className="num">{at > now ? `in ${duration(at - now)}` : utc(at)}</span>
    </span>
  );
}

function Row({ market }: { market: MarketView }) {
  const q = useQuestion(market.ref);
  const best = bests(market.book);
  const unit = market.ref.datum.unit;
  const lovelace = isLovelace(market);
  return (
    <Link className="mrow" href={`/markets/${market.id}`}>
      <span className="mq">
        <span className="title">{q ? titleOf(q, market.id) : <Skeleton w={260} />}</span>
        <span className="meta">
          <PhaseTag market={market} />
          <span className="tag">{market.optimistic ? "Optimistic resolver" : "Key resolver"}</span>
          <span className="mono dim small">{market.id.slice(0, 12)}</span>
        </span>
      </span>
      <span className="mcol">
        <span className="lab">
          <Half side="yes" size={10} /> YES bid / ask
        </span>
        <span className="pair">
          <Price price={best.yesBid?.datum.price} unit={unit} lovelace={lovelace} sub={false} />
          <span className="dim">/</span>
          <Price price={best.yesAsk?.datum.price} unit={unit} lovelace={lovelace} sub={false} />
        </span>
      </span>
      <span className="mcol">
        <span className="lab">
          <Half side="no" size={10} /> NO bid / ask
        </span>
        <span className="pair">
          <Price price={best.noBid?.datum.price} unit={unit} lovelace={lovelace} sub={false} />
          <span className="dim">/</span>
          <Price price={best.noAsk?.datum.price} unit={unit} lovelace={lovelace} sub={false} />
        </span>
      </span>
      <span className="mcol">
        <span className="lab">Locked</span>
        <span className="num">{lovelace ? `${ada(market.vault.collateral, 2)} ₳` : market.vault.collateral.toString()}</span>
      </span>
      <span className="mcol">
        <span className="lab">Per share</span>
        <span className="num">{lovelace ? `${ada(unit)} ₳` : unit.toString()}</span>
      </span>
      <span className="mcol end">
        <Deadline market={market} />
      </span>
    </Link>
  );
}

export function MarketsList() {
  const config = useConfig();
  const { state, error, loading } = useProtocol();
  const markets = state?.markets ?? [];
  const order = { open: 0, closed: 1, resolved: 2, expired: 3 } as const;
  const sorted = [...markets].sort((a, b) => order[a.phase] - order[b.phase] || a.ref.datum.closeTime - b.ref.datum.closeTime);
  return (
    <div className="page">
      <div className="wrap">
        <div className="page-head">
          <div>
            <h1>Markets</h1>
            <p>
              Every market on {config.networkLabel}: its question, the best prices on its book, the collateral its vaults lock, and where it
              stands. Prices are fractions of the payout per share.
            </p>
          </div>
          <Link className="pill go" href="/create">
            Create a market
          </Link>
        </div>
        <ChainGate>
          {error && !state && <div className="notice bad">Could not read the chain: {error}</div>}
          {!state && !error && (
            <div className="mlist">
              {[0, 1, 2].map((i) => (
                <div key={i} className="mrow ghost">
                  <Skeleton w={320} />
                  <Skeleton w={80} />
                  <Skeleton w={80} />
                  <Skeleton w={60} />
                </div>
              ))}
            </div>
          )}
          {state && sorted.length === 0 && (
            <div className="empty">
              <Half side="set" size={28} />
              <h2>No markets yet</h2>
              <p className="muted">
                The protocol is live on {config.networkLabel}; nobody has opened a market. Pick a live governance action and open the first
                one.
              </p>
              <Link className="pill go" href="/create">
                Create a market
              </Link>
            </div>
          )}
          {sorted.length > 0 && (
            <div className="mlist" aria-busy={loading}>
              {sorted.map((m) => (
                <Row key={m.id} market={m} />
              ))}
            </div>
          )}
          {state && (
            <p className="hint listfoot">
              Read from chain {utc(state.now)} · {state.orders.length} resting orders across {markets.length} markets · refreshes every 12 s
            </p>
          )}
        </ChainGate>
      </div>
    </div>
  );
}
