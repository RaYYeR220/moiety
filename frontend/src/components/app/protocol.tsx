"use client";

import type { ReactNode } from "react";

import { ada, bps, duration, short, utc } from "@/lib/format";

import { useSettings } from "../market/hooks";
import { AddrLink, Copy, TxLink } from "../ui";
import { useConfig } from "./providers";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function Hash({ value, head = 14, tail = 10 }: { value: string; head?: number; tail?: number }) {
  return (
    <span className="hashcell">
      <span className="mono" title={value}>
        {short(value, head, tail)}
      </span>
      <Copy text={value} label="Copy" />
    </span>
  );
}

function Ref({ r }: { r: { txHash: string; outputIndex: number } | null | undefined }) {
  if (!r) return <span className="dim">not published</span>;
  return <TxLink hash={r.txHash} label={<span className="mono">{`${short(r.txHash, 10, 6)}#${r.outputIndex}`}</span>} />;
}

/** A hex asset name as text, when it is printable ASCII. */
function printable(hex: string): string | null {
  if (!hex || hex.length % 2) return null;
  const text = hex.match(/../g)!.map((b) => String.fromCharCode(parseInt(b, 16))).join("");
  return /^[\x20-\x7e]+$/.test(text) ? text : null;
}

const SPEC = [
  { file: "README.md", title: "Protocol", text: "Validators, the parameter chain, Settings, time and tagged payments, protocol-level properties." },
  { file: "market.md", title: "Market", text: "The market NFT, its terms, the Settings snapshot, resolution, and the attacks each check stops." },
  { file: "shares.md", title: "Shares", text: "Complete sets, sharded vaults, redemption, Invalid refunds, sweeps and solvency." },
  { file: "book.md", title: "Book", text: "Resting orders, partial fills, cancels, the previous-input guard and the mint-match." },
  { file: "resolver.md", title: "Resolver and court", text: "Claims, disputes, the court seat, receipts, rulings, bond payouts and timing." },
];

export function Protocol() {
  const config = useConfig();
  const d = config.deployment;
  const settings = useSettings();
  const p = settings?.params;
  const repo = config.repoUrl;

  return (
    <div className="page">
      <div className="wrap">
        <div className="page-head">
          <div>
            <h1>Protocol</h1>
            <p>
              The deployment this app reads on {config.networkLabel}: every script hash, address and reference script, the Settings instance
              they are bound to, and where the rules are written down.
            </p>
          </div>
        </div>

        <div className="protogrid">
          <section className="panel">
            <div className="panel-head">
              <h2>Deployment</h2>
              <span className="tag">{config.networkLabel}</span>
            </div>
            {!d ? (
              <p className="muted">{config.deploymentProblem}.</p>
            ) : (
              <dl className="kv">
                <Row label="Network">
                  {d.network} · network id {d.networkId}
                </Row>
                <Row label="Deployed">{d.deployedAt ? utc(Date.parse(d.deployedAt)) : "–"}</Row>
                <Row label="Compiler">{d.blueprint.compiler ?? "–"}</Row>
                <Row label="Plutus">{d.blueprint.plutusVersion ?? "–"}</Row>
                <Row label="Settings launch">{d.transactions.settings ? <TxLink hash={d.transactions.settings} /> : "–"}</Row>
                <Row label="Reference scripts">{d.transactions.referenceScripts ? <TxLink hash={d.transactions.referenceScripts} /> : "–"}</Row>
                <Row label="Script holder">
                  <AddrLink address={d.referenceHolder.address} />
                </Row>
              </dl>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>Settings</h2>
              <span className="sub">ContractsLibrary settings_typed</span>
            </div>
            {d && (
              <dl className="kv">
                <Row label="Settings NFT policy">
                  <Hash value={d.settings.policyId} />
                </Row>
                <Row label="Token name">
                  <span className="mono">{d.settings.tokenName || "(empty)"}</span>
                  {printable(d.settings.tokenName) && <span className="muted"> “{printable(d.settings.tokenName)}”</span>}
                </Row>
                <Row label="Address">
                  <AddrLink address={d.settings.address} />
                </Row>
                <Row label="Governed by key">
                  <Hash value={d.settings.authKeyHash} />
                </Row>
                <Row label="Apply delay">{duration(d.settings.applyDelay)}</Row>
              </dl>
            )}
            <hr className="hair" />
            {p ? (
              <dl className="kv">
                <Row label="Paused">{p.paused ? <span className="tag warn">paused</span> : "no"}</Row>
                <Row label="Fee on winnings">{bps(p.feeBps)}</Row>
                <Row label="Creation fee">{ada(p.creationFee)} ₳</Row>
                <Row label="Bond">{ada(p.bond)} ₳</Row>
                <Row label="Liveness">{duration(p.liveness)}</Row>
                <Row label="Court window">{duration(p.courtWindow)}</Row>
                <Row label="Shortest claim window">{duration(p.minClaimWindow)}</Row>
                <Row label="Treasury">
                  <AddrLink address={p.treasury} />
                </Row>
              </dl>
            ) : (
              <p className="muted small">{d ? "Reading the live Settings UTxO…" : "–"}</p>
            )}
            <p className="hint">New markets copy fee, treasury, bond, liveness and court window from here; live markets never read Settings again.</p>
          </section>

          <section className="panel span2">
            <div className="panel-head">
              <h2>Scripts</h2>
              <span className="sub">Plutus V3 · published once as reference scripts at an address nothing can spend from</span>
            </div>
            {d && (
              <div className="scripts">
                {(
                  [
                    ["market", "Market NFTs and terms; its hash is the market policy id", d.scripts.market],
                    ["shares", "YES/NO shares and the collateral vaults; its hash is the shares policy id", d.scripts.shares],
                    ["book", "Resting orders: fill, cancel, mint-match", d.scripts.book],
                    ...(d.resolver ? ([["resolver", "Claims, disputes and the withdraw-0 that authorizes resolutions", d.resolver]] as const) : []),
                    ...(d.court
                      ? ([
                          ["court · YES", "Ruling script, mints its receipt", d.court.yesWins],
                          ["court · NO", "Ruling script, mints its receipt", d.court.noWins],
                          ["court · Invalid", "Ruling script, mints its receipt", d.court.invalid],
                        ] as const)
                      : []),
                  ] as const
                ).map(([name, what, s]) => (
                  <div key={name} className="script">
                    <div className="sname">
                      <b>{name}</b>
                      <span className="muted small">{what}</span>
                    </div>
                    <dl className="kv small">
                      <Row label="Hash">
                        <Hash value={s.hash} head={8} tail={6} />
                      </Row>
                      <Row label="Address">
                        <AddrLink address={s.address} />
                      </Row>
                      <Row label="Reference UTxO">
                        <Ref r={s.reference} />
                      </Row>
                    </dl>
                  </div>
                ))}
              </div>
            )}
          </section>

          {d?.dao && (
            <section className="panel span2">
              <div className="panel-head">
                <h2>Court DAO</h2>
                <span className="sub">ContractsLibrary DAO · stake, proposal and vote validators</span>
              </div>
              <dl className="kv">
                <Row label="Court token">
                  <Hash value={d.dao.token.policy + d.dao.token.name} />
                  <span className="block muted small">{d.dao.token.label}</span>
                </Row>
                <Row label="Proposal policy">
                  <Hash value={d.dao.proposal.hash} />
                </Row>
                <Row label="Stake validator">
                  <Hash value={d.dao.stake.hash} />
                </Row>
                <Row label="Vote validator">
                  <Hash value={d.dao.vote.hash} />
                </Row>
                <Row label="Thresholds">
                  <span className="num">
                    create {d.dao.thresholds.create} · accept {d.dao.thresholds.accept} · vote {d.dao.thresholds.vote} · execute{" "}
                    {d.dao.thresholds.execute}
                  </span>
                </Row>
                <Row label="Poll phases">
                  <span className="num">
                    draft {duration(d.dao.timings.draftLength)} · voting {duration(d.dao.timings.votingLength)} · tally{" "}
                    {duration(d.dao.timings.tallyLength)}
                  </span>
                </Row>
                {d.dao.seat && (
                  <Row label="Court seat">
                    <span className="mono">{short(d.dao.seat.name, 10, 6)}</span> · opened in <TxLink hash={d.dao.seat.createdAt.txHash} />
                  </Row>
                )}
                {(d.transactions.court ?? []).length > 0 && (
                  <Row label="Court transactions">
                    <span className="txlist">
                      {(d.transactions.court ?? []).map((h) => (
                        <TxLink key={h} hash={h} head={6} tail={4} />
                      ))}
                    </span>
                  </Row>
                )}
              </dl>
            </section>
          )}

          <section className="panel span2">
            <div className="panel-head">
              <h2>Specification and tests</h2>
              <span className="sub">The code is correct insofar as it matches the spec</span>
            </div>
            <div className="specgrid">
              {SPEC.map((s) => (
                <a key={s.file} className="speccard" href={`${repo}/blob/main/spec/${s.file}`} target="_blank" rel="noreferrer">
                  <b>{s.title}</b>
                  <span className="muted small">{s.text}</span>
                  <span className="mono dim small">spec/{s.file} ↗</span>
                </a>
              ))}
              <a className="speccard" href={`${repo}/blob/main/FEEDBACK.md`} target="_blank" rel="noreferrer">
                <b>Developer notes</b>
                <span className="muted small">What building on cardano-init, ContractsLibrary, Yaci DevKit and Tx3 was like.</span>
                <span className="mono dim small">FEEDBACK.md ↗</span>
              </a>
            </div>
            <dl className="kv testkv">
              <Row label="On-chain tests (Aiken)">
                <span className="num">{config.tests.onChain}</span>, every threat in the spec named by the test that refuses it
              </Row>
              <Row label="Devnet">End-to-end lifecycle on Yaci DevKit, including transactions the node must refuse</Row>
              <Row label="Reviews">Two review rounds on the validators, each closed with fixes and new attack tests</Row>
            </dl>
          </section>
        </div>
      </div>
    </div>
  );
}
