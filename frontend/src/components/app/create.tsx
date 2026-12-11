"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { epochStart } from "@/lib/epochs";
import { ada, bps, duration, parseAda, pct, short, utc } from "@/lib/format";
import { chunkUtf8, commit, governanceDoc, type QuestionDoc } from "@/lib/question";
import type { GovAction, Governance } from "@/lib/types";

import { ChainGate } from "../market/bits";
import { useSettings } from "../market/hooks";
import { Half } from "../ui";
import { loadRuntime, useConfig, useTx, useWallet } from "./providers";

const HOUR = 3600_000;

/** "2026-12-20T21:44" (UTC) for a datetime-local input. */
const toInput = (ms: number) => new Date(ms).toISOString().slice(0, 16);
const fromInput = (text: string) => {
  const ms = Date.parse(`${text}:00Z`);
  return Number.isFinite(ms) ? ms : null;
};

const TYPE_LABEL: Record<string, string> = {
  TreasuryWithdrawals: "Treasury withdrawal",
  InfoAction: "Info action",
  ParameterChange: "Parameter change",
  HardForkInitiation: "Hard fork",
  NewConstitution: "Constitution",
  NoConfidence: "No confidence",
  NewCommittee: "Committee",
};

function Gauge({ action }: { action: GovAction }) {
  if (action.drepYesPct === null) return <span className="muted small">no vote summary</span>;
  const yes = action.drepYesPct / 100;
  const t = action.threshold;
  return (
    <span className="gauge" title={`DRep yes ${pct(yes)}${t ? ` · needs ${pct(t, 0)}` : ""}`}>
      <span className="track">
        <span className="fill" style={{ width: `${Math.min(100, yes * 100)}%` }} />
        {t !== null && <span className="notch" style={{ left: `${t * 100}%` }} />}
      </span>
      <span className="num small">
        DRep yes {pct(yes)}
        {t !== null ? ` · needs ${pct(t, 0)}` : ""}
      </span>
    </span>
  );
}

export function CreateMarket({ governance, preselect }: { governance: Governance; preselect: string | null }) {
  const config = useConfig();
  const w = useWallet();
  const tx = useTx();
  const router = useRouter();
  const settings = useSettings();
  const params = settings?.params ?? null;
  const hasResolver = !!config.deployment?.resolver;

  const [source, setSource] = useState<"gov" | "own">(governance.actions.length > 0 ? "gov" : "own");
  const [picked, setPicked] = useState<string | null>(preselect ?? governance.actions[0]?.id ?? null);
  const action = governance.actions.find((a) => a.id === picked) ?? null;
  const [question, setQuestion] = useState("");
  const [rules, setRules] = useState("");
  const [url, setUrl] = useState("");
  const [unitText, setUnitText] = useState("1");
  const [resolver, setResolver] = useState<"optimistic" | "key">(hasResolver ? "optimistic" : "key");
  const [close, setClose] = useState("");
  const [resolveBy, setResolveBy] = useState("");
  const [claimBy, setClaimBy] = useState("");

  // Defaults: a governance market closes an hour before the epoch boundary
  // that decides the action (ratified or expired as epoch `expiresEpoch`
  // starts), so nobody trades on a known outcome; the deadlines leave the
  // shortest windows Settings allows, plus an hour.
  useEffect(() => {
    if (!params) return;
    const now = Date.now();
    const c = source === "gov" && action ? Math.max(epochStart(action.expiresEpoch) - HOUR, now + HOUR) : now + 3 * 24 * HOUR;
    const r = c + params.liveness + params.courtWindow + HOUR;
    const k = r + Math.max(params.minClaimWindow, HOUR) + HOUR;
    setClose(toInput(c));
    setResolveBy(toInput(r));
    setClaimBy(toInput(k));
  }, [params, source, action]);

  const closeMs = fromInput(close);
  const resolveMs = fromInput(resolveBy);
  const claimMs = fromInput(claimBy);
  const unit = parseAda(unitText);

  const doc: QuestionDoc | null = useMemo(() => {
    if (closeMs === null) return null;
    if (source === "gov") {
      if (!action) return null;
      return governanceDoc({
        id: action.id,
        tx: action.tx,
        index: action.index,
        type: action.type,
        title: action.title ?? `${TYPE_LABEL[action.type] ?? action.type} ${short(action.id, 14, 6)}`,
        expiresEpoch: action.expiresEpoch,
        closes: closeMs,
        question: question.trim() || undefined,
      });
    }
    if (!question.trim() || !rules.trim()) return null;
    return {
      v: 1,
      question: question.trim(),
      rules: rules.trim(),
      ...(url.trim() ? { source: { kind: "url" as const, url: url.trim() } } : {}),
      closes: new Date(closeMs).toISOString(),
    };
  }, [source, action, question, rules, url, closeMs]);

  const committed = useMemo(() => (doc ? commit(doc) : null), [doc]);
  const lines = committed ? chunkUtf8(committed.text) : [];

  const problems: string[] = [];
  if (!params) problems.push("Reading Settings…");
  if (params?.paused) problems.push("The protocol is paused: Settings refuses new markets.");
  if (unit === null || unit <= 0n || unit % 2n !== 0n) problems.push("The payout per share must be a positive, even number of lovelace.");
  if (closeMs === null || resolveMs === null || claimMs === null) problems.push("Set all three times.");
  if (params && closeMs !== null && resolveMs !== null && claimMs !== null) {
    if (closeMs <= Date.now() + 2 * 60_000) problems.push("Trading must close at least two minutes from now.");
    if (resolveMs - closeMs <= params.liveness + params.courtWindow)
      problems.push(`The resolve deadline must leave more than liveness + court window (${duration(params.liveness + params.courtWindow)}) after close.`);
    if (claimMs - resolveMs < params.minClaimWindow) problems.push(`The claim window must last at least ${duration(params.minClaimWindow)}.`);
  }
  if (!doc) problems.push(source === "gov" ? "Pick a governance action." : "Write the question and how it resolves.");
  if (resolver === "optimistic" && !hasResolver) problems.push("This deployment has no optimistic resolver.");

  const create = async () => {
    if (!committed || !config.deployment || unit === null || closeMs === null || resolveMs === null || claimMs === null || !w.wallet) return;
    const terms = {
      question: committed.hash,
      collateral: { policy: "", name: "" },
      unit,
      closeTime: closeMs,
      resolveDeadline: resolveMs,
      claimDeadline: claimMs,
      resolver:
        resolver === "optimistic"
          ? { kind: "script" as const, hash: config.deployment.resolver!.hash }
          : { kind: "key" as const, hash: w.wallet.keyHash },
    };
    let marketId: string | null = null;
    const rt = await loadRuntime();
    const hash = await tx.run("Create market", async (m) => {
      const res = await rt.buildCreateMarket(m, terms, committed.text);
      marketId = res.marketId;
      return res.built;
    });
    if (hash && marketId) {
      rt.rememberQuestion(committed.hash, committed.text, hash);
      router.push(`/markets/${marketId}`);
    }
  };

  return (
    <div className="page">
      <div className="wrap">
        <div className="page-head">
          <div>
            <h1>Create a market</h1>
            <p>
              Write the question as a document, commit to its hash on chain, and publish the document in the same transaction so anyone can
              read it back and check it.
            </p>
          </div>
        </div>
        <ChainGate>
          <div className="cgrid">
            <div className="cmain">
              <section className="panel">
                <div className="seg" role="group" aria-label="Question source">
                  <button type="button" aria-pressed={source === "gov"} onClick={() => setSource("gov")}>
                    Live governance action
                  </button>
                  <button type="button" aria-pressed={source === "own"} onClick={() => setSource("own")}>
                    Your own question
                  </button>
                </div>

                {source === "gov" && (
                  <div className="govpick">
                    {governance.error && <p className="hint bad">{governance.error}</p>}
                    {governance.actions.length === 0 && !governance.error && <p className="muted">No live governance actions right now.</p>}
                    {governance.actions.map((a) => (
                      <button key={a.id} type="button" className={`govcard${picked === a.id ? " on" : ""}`} onClick={() => setPicked(a.id)}>
                        <span className="row1">
                          <span className="tag">{TYPE_LABEL[a.type] ?? a.type}</span>
                          {a.withdrawal && <span className="num small">{ada(BigInt(a.withdrawal), 0)} ₳</span>}
                          <span className="muted small">decided as epoch {a.expiresEpoch} starts</span>
                        </span>
                        <span className="gtitle">{a.title ?? short(a.id, 18, 8)}</span>
                        <Gauge action={a} />
                      </button>
                    ))}
                    <p className="hint">
                      Mainnet governance, read from Koios (epoch {governance.epoch}). The DRep share is the ledger&apos;s vote tally, not a Moiety
                      price.
                    </p>
                  </div>
                )}

                <div className="field">
                  <label htmlFor="q">{source === "gov" ? "Question (optional: edit the wording)" : "Question"}</label>
                  <input
                    id="q"
                    className="input"
                    value={question}
                    placeholder={source === "gov" && doc ? doc.question : "Will … by …?"}
                    onChange={(e) => setQuestion(e.target.value)}
                  />
                </div>
                {source === "own" && (
                  <>
                    <div className="field">
                      <label htmlFor="rules">How it resolves (YES, NO and Invalid)</label>
                      <textarea
                        id="rules"
                        className="textarea"
                        rows={4}
                        value={rules}
                        placeholder="YES if … as reported by … NO otherwise. Invalid if …"
                        onChange={(e) => setRules(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="src">Resolution source (optional URL)</label>
                      <input id="src" className="input" value={url} onChange={(e) => setUrl(e.target.value)} />
                    </div>
                  </>
                )}
              </section>

              <section className="panel">
                <h2>Terms</h2>
                <div className="grid3">
                  <div className="field">
                    <label htmlFor="close">Trading closes (UTC)</label>
                    <input id="close" type="datetime-local" className="input num" value={close} onChange={(e) => setClose(e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="rd">Resolve deadline (UTC)</label>
                    <input id="rd" type="datetime-local" className="input num" value={resolveBy} onChange={(e) => setResolveBy(e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="cd">Claim deadline (UTC)</label>
                    <input id="cd" type="datetime-local" className="input num" value={claimBy} onChange={(e) => setClaimBy(e.target.value)} />
                  </div>
                </div>
                <div className="grid3">
                  <div className="field">
                    <label htmlFor="unit">Pays per winning share</label>
                    <div className="input-affix">
                      <input id="unit" className="input num" inputMode="decimal" value={unitText} onChange={(e) => setUnitText(e.target.value)} />
                      <span className="affix">₳</span>
                    </div>
                  </div>
                  <div className="field">
                    <span className="label">Resolver</span>
                    <div className="seg full" role="group" aria-label="Resolver">
                      <button type="button" aria-pressed={resolver === "optimistic"} disabled={!hasResolver} onClick={() => setResolver("optimistic")}>
                        Optimistic
                      </button>
                      <button type="button" aria-pressed={resolver === "key"} onClick={() => setResolver("key")}>
                        My key
                      </button>
                    </div>
                  </div>
                </div>
                {params && (
                  <p className="hint">
                    Settings snapshot taken at creation: fee {bps(params.feeBps)}, bond {ada(params.bond)} ₳, liveness {duration(params.liveness)},
                    court window {duration(params.courtWindow)}, creation fee {ada(params.creationFee)} ₳ to the treasury.
                  </p>
                )}
              </section>
            </div>

            <aside className="cside">
              <section className="panel tight">
                <h2>Question document</h2>
                {committed ? (
                  <>
                    <pre className="docpre">{JSON.stringify(JSON.parse(committed.text), null, 2)}</pre>
                    <dl className="kv small">
                      <dt>On-chain question</dt>
                      <dd className="mono">{short(committed.hash, 12, 10)}</dd>
                      <dt>Metadata</dt>
                      <dd>
                        label 674 · {lines.length} lines of ≤ 64 bytes
                      </dd>
                      <dt>Canonical form</dt>
                      <dd>sorted keys, no spaces · blake2b-256</dd>
                    </dl>
                  </>
                ) : (
                  <p className="muted small">The document appears here as you fill the form.</p>
                )}
                <hr className="hair" />
                {closeMs && resolveMs && claimMs && (
                  <ol className="mini-timeline small">
                    <li>
                      <span>Trading closes</span>
                      <span className="num">{utc(closeMs)}</span>
                    </li>
                    <li>
                      <span>Resolve by</span>
                      <span className="num">{utc(resolveMs)}</span>
                    </li>
                    <li>
                      <span>Claims until</span>
                      <span className="num">{utc(claimMs)}</span>
                    </li>
                  </ol>
                )}
                <button type="button" className="pill go wide" disabled={problems.length > 0 || !w.wallet} onClick={() => void create()}>
                  <Half side="set" size={12} /> Create market
                  {params ? ` · ${ada(params.creationFee)} ₳ fee` : ""}
                </button>
                {!w.wallet && <p className="hint">Connect a wallet to create.</p>}
                {problems.length > 0 && (
                  <ul className="problems">
                    {problems.map((p) => (
                      <li key={p} className="hint">
                        {p}
                      </li>
                    ))}
                  </ul>
                )}
                <p className="hint">
                  After it is created, open the market and mint the first sets. <Link href="/protocol" className="ul">How markets are checked</Link>
                </p>
              </section>
            </aside>
          </div>
        </ChainGate>
      </div>
    </div>
  );
}
