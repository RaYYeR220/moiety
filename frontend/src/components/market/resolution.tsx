"use client";

import type { AssertionRef } from "moiety-off-chain";
import { type ReactNode, useEffect, useState } from "react";

import type { CourtView } from "@/lib/chain/runtime";
import type { MarketView } from "@/lib/chain/read";
import { ada, duration, short, utc } from "@/lib/format";
import { assertionNft } from "@/lib/units";

import { loadRuntime, useConfig, useTx, useWallet } from "../app/providers";
import { AddrLink, Countdown, TxLink } from "../ui";
import { OUTCOME_LABEL } from "./bits";
import { useMintTx } from "./hooks";

type Outcome = "YesWins" | "NoWins" | "Invalid";
const OUTCOMES: Outcome[] = ["YesWins", "NoWins", "Invalid"];

type StepState = "done" | "current" | "upcoming" | "skip";

function Step({
  state,
  title,
  when,
  tx,
  children,
  last,
}: {
  state: StepState;
  title: string;
  when?: ReactNode;
  tx?: string | null;
  children?: ReactNode;
  last?: boolean;
}) {
  return (
    <li className={`step ${state}${last ? " last" : ""}`}>
      <span className="node" aria-hidden="true" />
      <div className="step-body">
        <div className="step-head">
          <h3>{title}</h3>
          <span className="step-meta">
            {when && <span className="muted small">{when}</span>}
            {tx && <TxLink hash={tx} />}
          </span>
        </div>
        {children && <div className="step-content">{children}</div>}
      </div>
    </li>
  );
}

function useCourt(assertion: AssertionRef | null, refreshKey: number): CourtView | null {
  const config = useConfig();
  const [view, setView] = useState<CourtView | null>(null);
  const key = assertion ? `${assertion.ref.txHash}#${assertion.ref.outputIndex}` : null;
  useEffect(() => {
    if (!assertion || !config.deployment || assertion.datum.status.kind === "Pending") {
      setView(null);
      return;
    }
    let cancelled = false;
    void loadRuntime()
      .then((rt) => rt.courtOf(config.deployment!, assertion))
      .then((v) => !cancelled && setView(v));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, config.deployment, refreshKey]);
  return view;
}

function useTrail(market: MarketView) {
  const config = useConfig();
  const [trail, setTrail] = useState<{ assertTx: string | null; disputeTx: string | null; receiptTx: string | null } | null>(null);
  const resolved = market.ref.datum.outcome !== null;
  const tx = market.ref.utxo.input.txHash;
  useEffect(() => {
    if (!resolved || !market.optimistic || !config.deployment) return;
    let cancelled = false;
    void loadRuntime()
      .then((rt) => rt.resolutionTrail(config.deployment!, tx))
      .then((t) => !cancelled && setTrail(t));
    return () => {
      cancelled = true;
    };
  }, [resolved, tx, market.optimistic, config.deployment]);
  return trail;
}

function AssertForm({ market, now }: { market: MarketView; now: number }) {
  const tx = useTx();
  const w = useWallet();
  const [outcome, setOutcome] = useState<Outcome>("YesWins");
  const d = market.ref.datum;
  const latest = d.resolveDeadline - d.courtWindow - d.liveness;
  const tooLate = now > latest;
  return (
    <div className="assert">
      <p className="ink2 small">
        Anyone can claim the outcome by locking the market&apos;s bond of <b className="num">{ada(d.bond)} ₳</b>. If nobody disputes it
        within <b>{duration(d.liveness)}</b>, it resolves the market and the bond comes back. Claims are open until{" "}
        <span className="num">{utc(latest)}</span>, which leaves room for a court.
      </p>
      <div className="seg" role="group" aria-label="Outcome to claim">
        {OUTCOMES.map((o) => (
          <button key={o} type="button" aria-pressed={outcome === o} onClick={() => setOutcome(o)}>
            {OUTCOME_LABEL[o]}
          </button>
        ))}
      </div>
      <div className="row-actions">
        <button
          type="button"
          className="pill go sm"
          disabled={!w.wallet || tooLate}
          onClick={() => void tx.run(`Assert ${OUTCOME_LABEL[outcome]}`, (m) => m.assert(market.id, outcome))}
        >
          Assert {OUTCOME_LABEL[outcome]} · bond {ada(d.bond)} ₳
        </button>
        {!w.wallet && <span className="hint">Connect a wallet to assert.</span>}
        {tooLate && <span className="hint refused">Too late to assert: a court would no longer fit before the resolve deadline.</span>}
      </div>
    </div>
  );
}

function CourtSteps({ a, court, now, market }: { a: AssertionRef; court: CourtView | null; now: number; market: MarketView }) {
  const tx = useTx();
  const w = useWallet();
  const [stake, setStake] = useState<bigint | null>(null);
  const poll = court?.poll ?? (a.datum.status.kind === "Disputed" ? (a.datum.status as { court?: string | null }).court ?? null : null);
  const phases = court?.phases;
  const d = market.ref.datum;

  useEffect(() => {
    if (!w.wallet || !poll) return;
    let cancelled = false;
    void w
      .client()
      .then((m) => m.stakePositions())
      .then((ps) => !cancelled && setStake(ps.reduce((t, p) => t + p.stake, 0n)))
      .catch(() => !cancelled && setStake(null));
    return () => {
      cancelled = true;
    };
  }, [w, poll]);

  const stage = court?.stage ?? "unknown";
  const ruled = stage === "ruled";
  const voting = stage === "voting";
  const courtState: StepState = ruled || stage === "closed-without-ruling" ? "done" : "current";

  return (
    <>
      <Step
        state={courtState}
        title="Court"
        when={phases ? (now < phases.tallyEnd ? <>closes in <Countdown to={phases.tallyEnd} /></> : `closed ${utc(phases.tallyEnd)}`) : undefined}
      >
        <p className="ink2 small">
          The dispute opened a poll of the court DAO in the same transaction, from the protocol&apos;s court seat: disputing needs no DAO stake.
          Its three options are the three ruling scripts.
          {poll && (
            <>
              {" "}
              Poll <span className="mono">{short(poll, 10, 6)}</span>.
            </>
          )}
        </p>
        {phases && (
          <ol className="phases">
            <li className={now >= phases.draftEnd || stage !== "draft" ? "done" : "on"}>
              <span>Draft</span>
              <span className="num">{utc(phases.draftEnd)}</span>
            </li>
            <li className={stage === "voting" ? "on" : now >= phases.votingEnd || stage === "tally" || ruled ? "done" : ""}>
              <span>Voting</span>
              <span className="num">{utc(phases.votingEnd)}</span>
            </li>
            <li className={stage === "tally" ? "on" : ruled ? "done" : ""}>
              <span>Tally</span>
              <span className="num">{utc(phases.tallyEnd)}</span>
            </li>
          </ol>
        )}
        {court?.tally && (
          <dl className="kv small tally">
            {OUTCOMES.map((o, i) => (
              <div key={o} className="scenrow">
                <dt>{OUTCOME_LABEL[o]}</dt>
                <dd className="num">{(court.tally![i] ?? 0n).toString()} stake</dd>
              </div>
            ))}
            {court.execute !== null && (
              <div className="scenrow">
                <dt className="dim">needed to win</dt>
                <dd className="num dim">{court.execute.toString()}</dd>
              </div>
            )}
          </dl>
        )}
        <div className="row-actions wrap-actions">
          {stage === "draft" && court?.draft && court.draft.cosigning >= court.draft.accept && poll && (
            <button type="button" className="pill sm" onClick={() => void tx.run("Open voting", (m) => m.acceptPoll(poll))}>
              Open voting
            </button>
          )}
          {stage === "draft" && court?.draft && court.draft.cosigning < court.draft.accept && (
            <span className="hint">
              Needs {(court.draft.accept - court.draft.cosigning).toString()} more cosigning stake before voting opens.
            </span>
          )}
          {voting && phases && now < phases.votingEnd && poll &&
            OUTCOMES.map((o) => (
              <button
                key={o}
                type="button"
                className="pill sm"
                disabled={!stake}
                onClick={() => void tx.run(`Vote ${OUTCOME_LABEL[o]}`, (m) => m.vote(poll, o))}
              >
                Vote {OUTCOME_LABEL[o]}
              </button>
            ))}
          {voting && phases && now < phases.votingEnd && !stake && (
            <span className="hint">Court members vote with staked court tokens; your wallet holds no stake position.</span>
          )}
          {voting && phases && now >= phases.votingEnd && poll && (
            <button type="button" className="pill sm" onClick={() => void tx.run("End voting", (m) => m.endVoting(poll))}>
              End voting
            </button>
          )}
          {stage === "tally" && phases && poll && now < phases.tallyEnd && (
            <button type="button" className="pill sm" onClick={() => void tx.run("Tally votes", (m) => m.tally(poll))}>
              Tally votes
            </button>
          )}
          {stage === "tally" && phases && poll && now >= phases.tallyEnd && (
            <button type="button" className="pill go sm" onClick={() => void tx.run("Close the poll", (m) => m.closePoll(poll))}>
              Close the poll
            </button>
          )}
        </div>
      </Step>
      <Step
        state={ruled ? "done" : stage === "closed-without-ruling" ? "skip" : "upcoming"}
        title="Receipt"
        tx={court?.receiptTx}
      >
        {ruled ? (
          <p className="ink2 small">
            The winning ruling script, <b>{OUTCOME_LABEL[court!.ruling ?? ""]}</b>, minted a permanent receipt named after the poll. It stays at
            the script&apos;s address forever, where anyone can read it.
          </p>
        ) : stage === "closed-without-ruling" ? (
          <p className="ink2 small">The poll closed without a strict winner above the execute threshold: no receipt, no ruling.</p>
        ) : (
          <p className="muted small">When the poll closes with a winner, that ruling script mints a receipt.</p>
        )}
      </Step>
      <Step state={ruled ? "current" : "upcoming"} title="Rule">
        {ruled ? (
          <>
            <p className="ink2 small">
              Anyone applies the receipt: the market resolves to {OUTCOME_LABEL[court!.ruling ?? ""]}. Of the{" "}
              <span className="num">{ada(a.held)} ₳</span> bonded, the side the ruling agrees with gets its own bond back plus half the
              other&apos;s; the other half goes to the market&apos;s treasury.
            </p>
            <div className="row-actions">
              <button
                type="button"
                className="pill go sm"
                disabled={!w.wallet || now > d.resolveDeadline}
                onClick={() => void tx.run("Apply the ruling", (m) => m.rule(a.ref))}
              >
                Apply the ruling
              </button>
              {now > d.resolveDeadline && <span className="hint refused">Past the resolve deadline: the market settles as Invalid; withdraw to split the bonds.</span>}
            </div>
          </>
        ) : (
          <p className="muted small">The receipt resolves the market once anyone applies it, before {utc(d.resolveDeadline)}.</p>
        )}
      </Step>
    </>
  );
}

function OptimisticTimeline({ market, now, createdTx, refreshKey }: { market: MarketView; now: number; createdTx: string | null; refreshKey: number }) {
  const config = useConfig();
  const tx = useTx();
  const w = useWallet();
  const d = market.ref.datum;
  const resolved = d.outcome !== null;
  const live = [...market.assertions].sort((x, y) => y.datum.assertedAt - x.datum.assertedAt);
  const primary = resolved ? null : (live[0] ?? null);
  const court = useCourt(primary, refreshKey);
  const trail = useTrail(market);
  const assertTxLive = useMintTx(primary && config.deployment ? assertionNft(config.deployment, primary.id) : null);
  const disputed = primary ? primary.datum.status.kind === "Disputed" : trail ? trail.disputeTx !== null : false;
  const closed = now >= d.closeTime;
  const pending = primary?.datum.status.kind === "Pending";
  const livenessOver = primary ? now > primary.datum.livenessEnd : false;

  return (
    <ol className="timeline">
      <Step state={closed ? "done" : "current"} title="Trading" when={closed ? `closed ${utc(d.closeTime)}` : <>closes in <Countdown to={d.closeTime} /></>} tx={createdTx}>
        {!closed && <p className="muted small">Claims about the outcome open when trading closes.</p>}
      </Step>

      <Step
        state={primary || resolved ? "done" : closed && market.phase !== "expired" ? "current" : market.phase === "expired" ? "skip" : "upcoming"}
        title="Proposed"
        when={primary ? utc(primary.datum.assertedAt) : undefined}
        tx={primary ? (assertTxLive ?? (primary.datum.status.kind === "Pending" ? primary.ref.txHash : null)) : trail?.assertTx}
      >
        {primary ? (
          <p className="ink2 small">
            <AddrLink address={primary.datum.proposer} /> claims <b>{OUTCOME_LABEL[primary.datum.outcome]}</b> and bonds{" "}
            <b className="num">{ada(primary.datum.bond)} ₳</b>.
          </p>
        ) : resolved ? (
          <p className="muted small">
            {disputed
              ? "A bonded claim was challenged before its liveness ended, so the court decided the outcome."
              : "A bonded claim stood through its liveness and settled this market."}
          </p>
        ) : closed && market.phase !== "expired" ? (
          <AssertForm market={market} now={now} />
        ) : market.phase === "expired" ? (
          <p className="muted small">Nobody resolved the market by its deadline: it settles as Invalid.</p>
        ) : null}
      </Step>

      <Step
        state={primary ? (pending && !livenessOver ? "current" : "done") : resolved ? "done" : "upcoming"}
        title="Liveness"
        when={
          primary
            ? disputed
              ? `challenged ${utc((primary.datum.status as { disputedAt: number }).disputedAt)}`
              : now < primary.datum.livenessEnd
                ? <>ends in <Countdown to={primary.datum.livenessEnd} /></>
                : `ended ${utc(primary.datum.livenessEnd)}`
            : resolved && disputed
              ? "challenged"
              : undefined
        }
        tx={disputed ? (primary ? primary.ref.txHash : trail?.disputeTx) : undefined}
      >
        {primary && pending && !livenessOver && (
          <>
            <p className="ink2 small">
              Anyone who thinks the claim is wrong disputes it by matching the bond ({ada(d.bond)} ₳). The dispute opens the court in the same
              transaction.
            </p>
            <div className="row-actions">
              <button
                type="button"
                className="pill sm"
                disabled={!w.wallet}
                onClick={() => void tx.run("Dispute the claim", (m) => m.dispute(primary.ref))}
              >
                Dispute · bond {ada(d.bond)} ₳
              </button>
            </div>
          </>
        )}
        {primary && disputed && (
          <p className="ink2 small">
            Disputed by <AddrLink address={(primary.datum.status as { disputer: string }).disputer} />, who matched the bond. Both bonds now
            sit with the claim: <b className="num">{ada(primary.held)} ₳</b>.
          </p>
        )}
        {!primary && !resolved && <p className="muted small">An undisputed claim stands after {duration(d.liveness)}.</p>}
        {!primary && resolved && disputed && (
          <p className="muted small">The disputer matched the bond, and the same transaction opened the court.</p>
        )}
      </Step>

      {disputed && primary ? (
        <CourtSteps a={primary} court={court} now={now} market={market} />
      ) : disputed && resolved ? (
        <Step state="done" title="Court" when="ruled" tx={trail?.receiptTx}>
          <p className="muted small">The court ruled on the dispute; its receipt, read by the ruling transaction, resolved the market.</p>
        </Step>
      ) : (
        <Step state={resolved ? "done" : primary && livenessOver ? "current" : "upcoming"} title="Final">
          {primary && pending && livenessOver && (
            <>
              <p className="ink2 small">Nobody disputed the claim. Anyone finalizes it: the market resolves and the proposer&apos;s bond comes back.</p>
              <div className="row-actions">
                <button
                  type="button"
                  className="pill go sm"
                  disabled={!w.wallet || now > d.resolveDeadline}
                  onClick={() => void tx.run("Finalize the claim", (m) => m.finalize(primary.ref))}
                >
                  Finalize {OUTCOME_LABEL[primary.datum.outcome]}
                </button>
              </div>
            </>
          )}
        </Step>
      )}

      <Step
        state={resolved ? "done" : market.phase === "expired" ? "done" : "upcoming"}
        title={resolved ? `Resolved · ${OUTCOME_LABEL[d.outcome!]}` : market.phase === "expired" ? "Expired · Invalid" : "Resolved"}
        when={resolved ? undefined : `by ${utc(d.resolveDeadline)}`}
        tx={resolved ? market.ref.utxo.input.txHash : null}
        last
      >
        {resolved && (
          <p className="ink2 small">
            Winning shares redeem for one unit less the {d.feeBps / 100}% fee until {utc(d.claimDeadline)}. Redeem from your position.
          </p>
        )}
        {market.phase === "expired" && (
          <p className="ink2 small">Every share refunds half a unit, with no fee, until {utc(d.claimDeadline)}.</p>
        )}
      </Step>
    </ol>
  );
}

function KeyTimeline({ market, now, createdTx }: { market: MarketView; now: number; createdTx: string | null }) {
  const tx = useTx();
  const w = useWallet();
  const d = market.ref.datum;
  const resolved = d.outcome !== null;
  const isResolver = w.wallet?.keyHash === d.resolver.hash;
  const closed = now >= d.closeTime;
  return (
    <ol className="timeline">
      <Step state={closed ? "done" : "current"} title="Trading" when={closed ? `closed ${utc(d.closeTime)}` : <>closes in <Countdown to={d.closeTime} /></>} tx={createdTx} />
      <Step
        state={resolved ? "done" : closed && market.phase !== "expired" ? "current" : market.phase === "expired" ? "skip" : "upcoming"}
        title="Resolver signs"
        when={`by ${utc(d.resolveDeadline)}`}
      >
        <p className="ink2 small">
          This market names a {d.resolver.kind === "key" ? "key" : "script"} as its resolver ({short(d.resolver.hash, 10, 6)}): only it can
          record the outcome, once, between close and the resolve deadline.
        </p>
        {isResolver && closed && !resolved && market.phase !== "expired" && (
          <div className="row-actions">
            {OUTCOMES.map((o) => (
              <button key={o} type="button" className="pill sm" onClick={() => void tx.run(`Resolve ${OUTCOME_LABEL[o]}`, (m) => m.resolve(market.id, o))}>
                Resolve {OUTCOME_LABEL[o]}
              </button>
            ))}
          </div>
        )}
      </Step>
      <Step
        state={resolved || market.phase === "expired" ? "done" : "upcoming"}
        title={resolved ? `Resolved · ${OUTCOME_LABEL[d.outcome!]}` : market.phase === "expired" ? "Expired · Invalid" : "Resolved"}
        tx={resolved ? market.ref.utxo.input.txHash : null}
        last
      />
    </ol>
  );
}

/** Assertions left on a settled market: anyone closes them and the bonds go where the rules send them. */
function Leftovers({ market, now }: { market: MarketView; now: number }) {
  const tx = useTx();
  const w = useWallet();
  const d = market.ref.datum;
  const settled = d.outcome !== null || now > d.resolveDeadline;
  if (!settled || market.assertions.length === 0) return null;
  return (
    <div className="leftovers">
      <h3>Open claims</h3>
      {market.assertions.map((a) => {
        const wrong = d.outcome !== null && a.datum.status.kind === "Pending" && a.datum.outcome !== d.outcome;
        return (
          <div key={`${a.ref.txHash}#${a.ref.outputIndex}`} className="orow">
            <span>
              Claim {OUTCOME_LABEL[a.datum.outcome]} · {a.datum.status.kind === "Pending" ? "undisputed" : "disputed"}
            </span>
            <span className="num">{ada(a.held)} ₳</span>
            <span className="muted small">{wrong ? "wrong: its bond goes to the treasury" : "bonds go back by the rules"}</span>
            <button type="button" className="pill xs" disabled={!w.wallet} onClick={() => void tx.run("Withdraw the claim", (m) => m.withdrawAssertion(a.ref))}>
              Withdraw
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function ResolutionPanel({ market, now, createdTx, refreshKey }: { market: MarketView; now: number; createdTx: string | null; refreshKey: number }) {
  const tx = useTx();
  const w = useWallet();
  const d = market.ref.datum;
  const sweepable = now > d.claimDeadline && market.vault.count > 0;
  return (
    <section className="panel" aria-labelledby="res-h">
      <div className="panel-head">
        <h2 id="res-h">Resolution</h2>
        <span className="sub">{market.optimistic ? "Bonded claim, liveness, DAO court · anyone can act" : "Resolved by a named key"}</span>
      </div>
      {market.optimistic ? (
        <OptimisticTimeline market={market} now={now} createdTx={createdTx} refreshKey={refreshKey} />
      ) : (
        <KeyTimeline market={market} now={now} createdTx={createdTx} />
      )}
      <Leftovers market={market} now={now} />
      {sweepable && (
        <div className="notice">
          <div>
            The claim window ended {utc(d.claimDeadline)}. Anyone can sweep what the vaults still hold to the market&apos;s treasury.{" "}
            <button type="button" className="pill xs" disabled={!w.wallet} onClick={() => void tx.run("Sweep the vaults", (m) => m.sweep(market.id))}>
              Sweep
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
