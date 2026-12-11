"use client";

import Link from "next/link";
import { useState } from "react";

import type { MarketView } from "@/lib/chain/read";
import { ada, bps, count, duration, short, utc } from "@/lib/format";
import { payout } from "@/lib/math";
import { marketNft } from "@/lib/units";

import { useConfig, useNow, useProtocol, useWallet } from "../app/providers";
import { AddrLink, Copy, Half, Skeleton, TxLink } from "../ui";
import { ChainGate, isLovelace, OUTCOME_LABEL, PhaseTag } from "./bits";
import { MatchZone, OrderBook } from "./book";
import { titleOf, useQuestion, useSettings, useSupply } from "./hooks";
import { ResolutionPanel } from "./resolution";
import { PositionPanel, TradePanel } from "./trade";

function Conservation({ market, supply }: { market: MarketView; supply: { yes: bigint | null; no: bigint | null } | null }) {
  const d = market.ref.datum;
  const lovelace = isLovelace(market);
  const fmt = (v: bigint) => (lovelace ? `${ada(v, 2)} ₳` : `${v}`);
  const yes = supply?.yes ?? null;
  const no = supply?.no ?? null;
  const locked = market.vault.collateral;
  let verdict: "holds" | "broken" | "unknown" = "unknown";
  let owed: bigint | null = null;
  if (yes !== null && no !== null) {
    owed = market.settlement ? payout(market.settlement, d.unit, yes, no) : (yes > no ? yes : no) * d.unit;
    const equal = market.settlement !== null || yes === no;
    verdict = locked >= owed && equal ? "holds" : "broken";
  }
  return (
    <div className={`conservation ${verdict}`} role="status" aria-label="Collateral and supply">
      <div className="cells">
        <span className="cell">
          <span className="lab">Collateral locked</span>
          <span className="num big">{fmt(locked)}</span>
        </span>
        <span className="eq" aria-hidden="true">
          {market.settlement ? "≥" : "="}
        </span>
        <span className="cell">
          <span className="lab">
            <Half side="yes" size={10} /> YES supply
          </span>
          <span className="num big">{yes === null ? <Skeleton w={40} /> : count(yes)}</span>
        </span>
        <span className="eq" aria-hidden="true">
          {market.settlement ? "·" : "="}
        </span>
        <span className="cell">
          <span className="lab">
            <Half side="no" size={10} /> NO supply
          </span>
          <span className="num big">{no === null ? <Skeleton w={40} /> : count(no)}</span>
        </span>
      </div>
      <p className="small">
        {verdict === "holds" ? (
          <>
            <span className="tag lit">
              <span className="dot" />
              holds
            </span>{" "}
            {market.settlement
              ? `Vaults hold at least what outstanding shares are owed under ${OUTCOME_LABEL[market.settlement]} (${fmt(owed!)}).`
              : `Every YES has its NO, and the ${market.vault.count} ${market.vault.count === 1 ? "vault holds" : "vaults hold"} ${fmt(d.unit)} for each pair.`}
          </>
        ) : verdict === "broken" ? (
          <span className="bad">Supply and collateral disagree: {fmt(locked)} locked against {fmt(owed!)} owed.</span>
        ) : (
          <span className="muted">Recomputed from chain on every read: vault UTxOs against the YES and NO token supplies.</span>
        )}
      </p>
    </div>
  );
}

function Terms({ market, mintTx }: { market: MarketView; mintTx: string | null }) {
  const config = useConfig();
  const d = market.ref.datum;
  const lovelace = isLovelace(market);
  const [open, setOpen] = useState(false);
  return (
    <section className="panel" aria-labelledby="terms-h">
      <div className="panel-head">
        <h2 id="terms-h">Terms</h2>
        <span className="sub">Fixed at creation; fee, treasury, bond, liveness and court window copied from Settings</span>
      </div>
      <dl className="kv">
        <dt>Pays per winning share</dt>
        <dd className="num">{lovelace ? `${ada(d.unit)} ₳` : `${d.unit} of ${short(d.collateral.policy + d.collateral.name, 10, 6)}`}</dd>
        <dt>Fee on winning payouts</dt>
        <dd className="num">{bps(d.feeBps)}</dd>
        <dt>Bond (claim and dispute)</dt>
        <dd className="num">{ada(d.bond)} ₳</dd>
        <dt>Liveness</dt>
        <dd className="num">{duration(d.liveness)}</dd>
        <dt>Court window</dt>
        <dd className="num">{duration(d.courtWindow)}</dd>
        <dt>Trading closes</dt>
        <dd className="num">{utc(d.closeTime)}</dd>
        <dt>Resolve deadline</dt>
        <dd className="num">{utc(d.resolveDeadline)}</dd>
        <dt>Claim deadline</dt>
        <dd className="num">{utc(d.claimDeadline)}</dd>
        <dt>Resolver</dt>
        <dd>
          {market.optimistic ? "Optimistic resolver" : d.resolver.kind === "key" ? "Key" : "Script"}{" "}
          <span className="mono dim">{short(d.resolver.hash, 8, 6)}</span>
        </dd>
        <dt>Treasury</dt>
        <dd>
          <AddrLink address={d.treasury} />
        </dd>
      </dl>
      <button type="button" className="pill xs quiet more" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? "Fewer details" : "On-chain identifiers"}
      </button>
      {open && config.deployment && (
        <dl className="kv small">
          <dt>Market id</dt>
          <dd className="mono">{market.id}</dd>
          <dt>Market NFT</dt>
          <dd className="mono">{short(marketNft(config.deployment, market.id), 14, 10)}</dd>
          <dt>Question hash</dt>
          <dd className="mono">{d.question}</dd>
          <dt>Market UTxO</dt>
          <dd>
            <TxLink hash={market.ref.utxo.input.txHash} label={<span className="mono">{`${short(market.ref.utxo.input.txHash, 10, 6)}#${market.ref.utxo.input.outputIndex}`}</span>} />
          </dd>
          {mintTx && (
            <>
              <dt>Created in</dt>
              <dd>
                <TxLink hash={mintTx} />
              </dd>
            </>
          )}
        </dl>
      )}
    </section>
  );
}

export function MarketDetail({ id }: { id: string }) {
  const config = useConfig();
  const { state, error, at } = useProtocol();
  const w = useWallet();
  const tick = useNow(1000);
  const market = state?.markets.find((m) => m.id === id) ?? null;
  const q = useQuestion(market?.ref);
  const supply = useSupply(config, market?.id, at);
  const settings = useSettings();
  // Chain time, advanced by the local clock between reads.
  const now = state ? state.now + Math.max(0, tick - at) : tick;
  const paused = settings === undefined ? null : (settings?.params.paused ?? null);

  return (
    <div className="page">
      <div className="wrap">
        <Link href="/markets" className="back muted small">
          ← Markets
        </Link>
        <ChainGate>
          {!state && !error && (
            <div className="mhead">
              <Skeleton w={520} />
            </div>
          )}
          {error && !state && <div className="notice bad">Could not read the chain: {error}</div>}
          {state && !market && (
            <div className="empty">
              <h2>No market {short(id, 10, 6)}</h2>
              <p className="muted">There is no market with this id on {config.networkLabel}.</p>
              <Link className="pill" href="/markets">
                All markets
              </Link>
            </div>
          )}
          {market && (
            <>
              <header className="mhead">
                <div className="tags">
                  <PhaseTag market={market} />
                  <span className="tag">{market.optimistic ? "Optimistic resolver" : "Key resolver"}</span>
                  {paused && <span className="tag warn">Protocol paused · minting off</span>}
                </div>
                <h1>{q ? titleOf(q, market.id) : <Skeleton w={480} />}</h1>
                {q?.status === "verified" && (
                  <div className="qdoc">
                    <p className="ink2">{q.doc.rules}</p>
                    <p className="small muted">
                      <span className="tag lit">
                        <span className="dot" />
                        question verified
                      </span>{" "}
                      blake2b-256 of the document in the creation transaction{q.mintTx && <> (<TxLink hash={q.mintTx} />)</>} equals the
                      market&apos;s question <span className="mono">{short(market.ref.datum.question, 8, 6)}</span>
                      <Copy text={q.text} label="Copy the question document" />
                    </p>
                  </div>
                )}
                {q?.status === "missing" && (
                  <p className="small muted">
                    This market published no question document on chain. It commits to the hash{" "}
                    <span className="mono">{short(market.ref.datum.question, 10, 8)}</span>.
                  </p>
                )}
                {q?.status === "mismatch" && (
                  <p className="small bad">The document in the creation transaction does not hash to this market&apos;s question. Do not trust its wording.</p>
                )}
              </header>

              <Conservation market={market} supply={supply} />

              <div className="mgrid">
                <div className="mmain">
                  {market.phase === "open" && <MatchZone market={market} paused={paused} />}
                  <OrderBook market={market} />
                  <ResolutionPanel market={market} now={now} createdTx={q && "mintTx" in q ? q.mintTx : null} refreshKey={at} />
                  <Terms market={market} mintTx={q && "mintTx" in q ? q.mintTx : null} />
                </div>
                <aside className="mside">
                  {market.settlement === null ? (
                    <>
                      <TradePanel market={market} now={now} paused={paused} />
                      <PositionPanel market={market} now={now} />
                    </>
                  ) : (
                    <>
                      <PositionPanel market={market} now={now} />
                      <div className="notice small">
                        <div>
                          The book closed when the market settled: orders no longer fill. Makers take their orders back with Cancel; winning
                          shares redeem until {utc(market.ref.datum.claimDeadline)}.
                        </div>
                      </div>
                    </>
                  )}
                  {w.wallet && w.networkMismatch && <div className="notice bad">Your wallet is on another network.</div>}
                </aside>
              </div>
            </>
          )}
        </ChainGate>
      </div>
    </div>
  );
}
