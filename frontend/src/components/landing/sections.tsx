import Link from "next/link";

import { ada, pct, short } from "@/lib/format";
import type { GovAction, Governance } from "@/lib/types";

import { Fig, FigSource } from "./figures";

function Label({ children }: { children: string }) {
  return (
    <p className="slabel">
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M5 1a4 4 0 0 0 0 8z" fill="currentColor" />
        <path d="M5 1a4 4 0 0 1 0 8" fill="none" stroke="currentColor" />
      </svg>
      {children}
    </p>
  );
}

/** A disc split into its two halves; `gap` pulls them apart. */
function Halves({ size = 84, gap = 10, lit = false }: { size?: number; gap?: number; lit?: boolean }) {
  const r = size / 2 - 1;
  const c = size / 2;
  const w = size + gap;
  return (
    <svg width={w} height={size} viewBox={`0 0 ${w} ${size}`} aria-hidden="true" className="halves">
      <path d={`M${c} ${c - r}a${r} ${r} 0 0 0 0 ${2 * r}z`} fill={lit ? "#d2f53c" : "#e8ece6"} />
      <path d={`M${c + gap} ${c - r}a${r} ${r} 0 0 1 0 ${2 * r}z`} fill="none" stroke={lit ? "#d2f53c" : "#e8ece6"} strokeWidth="1.2" />
    </svg>
  );
}

export function HowItWorks() {
  return (
    <section className="lsec" id="how" aria-labelledby="how-h">
      <div className="wrap">
        <div className="shead">
          <Label>How a market works</Label>
          <h2 id="how-h">One ada, two halves.</h2>
          <p>
            Every share is half of a complete set. Locking one unit mints one YES and one NO; the pair always burns back for the unit before the
            market settles, so a price is only ever a view on which half will be worth it.
          </p>
        </div>
        <ol className="steps4">
          <li>
            <div className="art">
              <svg width="84" height="84" viewBox="0 0 84 84" aria-hidden="true">
                <circle cx="42" cy="42" r="41" fill="none" stroke="#e8ece6" strokeOpacity=".35" />
                <text x="42" y="48" textAnchor="middle" className="svgnum">
                  1 ₳
                </text>
              </svg>
            </div>
            <h3>
              <span className="n">01</span> Lock
            </h3>
            <p>
              Lock <b className="num">1 ₳</b> in a vault and receive <b>1 YES + 1 NO</b>. Collateral locked always equals the supply of each half.
            </p>
          </li>
          <li>
            <div className="art">
              <Halves gap={16} />
            </div>
            <h3>
              <span className="n">02</span> Trade
            </h3>
            <p>
              Sell the half you don&apos;t believe in. A YES at <b className="num">0.62</b> means the book prices YES at 62%; NO trades at the
              rest.
            </p>
          </li>
          <li>
            <div className="art">
              <svg width="84" height="84" viewBox="0 0 84 84" aria-hidden="true">
                <path d="M42 1a41 41 0 0 0 0 82z" fill="#e8ece6" />
                <path d="M42 1a41 41 0 0 1 0 82" fill="none" stroke="#e8ece6" strokeOpacity=".25" strokeDasharray="2 4" />
              </svg>
            </div>
            <h3>
              <span className="n">03</span> Resolve
            </h3>
            <p>A bonded claim records the outcome once, after trading closes. Anyone can make it, and anyone can dispute it.</p>
          </li>
          <li>
            <div className="art">
              <svg width="84" height="84" viewBox="0 0 84 84" aria-hidden="true">
                <path d="M42 1a41 41 0 0 0 0 82z" fill="#d2f53c" />
                <path d="M42 1a41 41 0 0 1 0 82" fill="none" stroke="#8b948d" strokeOpacity=".45" strokeDasharray="1 5" />
              </svg>
            </div>
            <h3>
              <span className="n">04</span> Redeem
            </h3>
            <p>
              The winning half redeems for <b className="num">1 ₳</b> less the <Fig k="fee" /> fee: <b className="accent"><Fig k="winner" /></b>. The
              other half pays nothing. If the market is Invalid, every share refunds <b className="num">0.5 ₳</b>, fee-free.
            </p>
          </li>
        </ol>
        <p className="fignote">
          <FigSource />. Every market copies its fee when it is created; nothing changes it afterwards.
        </p>
      </div>
    </section>
  );
}

export function TwoBids() {
  return (
    <section className="lsec" id="match" aria-labelledby="match-h2">
      <div className="wrap split">
        <div className="shead">
          <Label>The batcherless book</Label>
          <h2 id="match-h2">Two bids make a market.</h2>
          <p>
            Orders rest on chain as UTxOs, and anyone fills any part of one at its price. When a YES bid and a NO bid add up to one unit or
            more, nobody needs to hold shares: the pair is minted fresh from the bids&apos; own ada, each bid gets its half, and whoever submits
            the transaction keeps the difference.
          </p>
          <ul className="ticks">
            <li>No batcher and no keeper: the Match button is open to anyone.</li>
            <li>Each maker trades at its own price; neither validator refers to the other.</li>
            <li>The match is two ordinary fills and one complete-set mint in a single transaction.</li>
          </ul>
        </div>
        <div className="matchart" role="img" aria-label="A YES bid at 0.62 and a NO bid at 0.40 overlap by 0.02: 100 sets minted, 100 ada locked, 2 ada to the matcher">
          <div className="needles">
            <div className="needle yes" style={{ height: "62%" }}>
              <span className="nlab">
                YES bid <b className="num">0.62</b>
              </span>
            </div>
            <div className="overlap" style={{ top: "60%", height: "2%" }} />
            <div className="needle no" style={{ height: "40%" }}>
              <span className="nlab">
                NO bid <b className="num">0.40</b>
              </span>
            </div>
            <span className="bandcap">band = 1 ₳</span>
          </div>
          <div className="matchsum">
            <p className="num eqline">
              0.62 + 0.40 = <b>1.02</b> ≥ 1
            </p>
            <dl>
              <div>
                <dt>Sets minted</dt>
                <dd className="num">100</dd>
              </div>
              <div>
                <dt>Locked in a vault</dt>
                <dd className="num">100 ₳</dd>
              </div>
              <div>
                <dt>To the matcher</dt>
                <dd className="num accent">2.00 ₳</dd>
              </div>
            </dl>
            <span className="tag">example numbers</span>
          </div>
        </div>
      </div>
    </section>
  );
}

export function Settled() {
  return (
    <section className="lsec" id="settled" aria-labelledby="set-h">
      <div className="wrap">
        <div className="shead">
          <Label>Optimistic resolution, DAO court</Label>
          <h2 id="set-h">Settled in the open.</h2>
          <p>
            No oracle key decides a market. Anyone claims the outcome with a bond; a claim nobody challenges stands. A challenge goes to a court
            whose verdict leaves a receipt anyone can apply.
          </p>
        </div>
        <div className="flow">
          <div className="lane main">
            <div className="node">
              <b>Claim</b>
              <span>Anyone asserts the outcome and locks the market&apos;s bond, <Fig k="bond" />.</span>
            </div>
            <div className="edge" />
            <div className="node">
              <b>Liveness</b>
              <span>
                <Fig k="liveness" /> for anyone to object.
              </span>
            </div>
            <div className="edge" />
            <div className="node end">
              <b>Final</b>
              <span>Unchallenged, anyone finalizes it: the market resolves and the bond goes back.</span>
            </div>
          </div>
          <div className="lane branch">
            <div className="fork" aria-hidden="true" />
            <div className="node">
              <b>Dispute</b>
              <span>Match the bond. The same transaction opens a DAO poll through the protocol&apos;s court seat: no DAO stake needed to object.</span>
            </div>
            <div className="edge" />
            <div className="node">
              <b>Court</b>
              <span>Draft, voting, tally. Its three options are three ruling scripts, inside a <Fig k="courtWindow" /> court window.</span>
            </div>
            <div className="edge" />
            <div className="node">
              <b>Receipt</b>
              <span>The winning ruling mints a permanent receipt named after the poll.</span>
            </div>
            <div className="edge" />
            <div className="node end">
              <b>Rule</b>
              <span>Anyone applies it. The side the ruling agrees with gets its bond back plus half the loser&apos;s; the other half goes to the treasury.</span>
            </div>
          </div>
        </div>
        <p className="fignote">
          A wrong claim nobody disputed still loses: once the market settles another way, its bond goes to the treasury. <FigSource />.
        </p>
      </div>
    </section>
  );
}

export function Library() {
  return (
    <section className="lsec" id="library" aria-labelledby="lib-h">
      <div className="wrap">
        <div className="shead">
          <Label>Built on ContractsLibrary</Label>
          <h2 id="lib-h">Library parts, not a fork.</h2>
          <p>
            Moiety composes IOG&apos;s ContractsLibrary instead of reinventing it, on a project scaffolded with cardano-init: Aiken validators,
            MeshJS transaction parts, a Yaci DevKit devnet.
          </p>
        </div>
        <div className="cards3">
          <div className="lcard">
            <h3>Settings</h3>
            <p>
              One settings_typed instance holds the fee, treasury, bond, liveness and court window. A new market copies them; a live market never
              reads Settings again. Pause stops new markets and new shares, never exits.
            </p>
          </div>
          <div className="lcard">
            <h3>DAO</h3>
            <p>
              The court is a ContractsLibrary DAO. Its polls choose between three ruling scripts, and the winner leaves a receipt that the
              resolver reads, so a ruling cannot be closed and then ignored.
            </p>
          </div>
          <div className="lcard">
            <h3>Pluggable authorization</h3>
            <p>
              A market&apos;s resolver and an order&apos;s owner are credentials: a key, a multisig, a DAO or the optimistic resolver script, each
              checked with one library call.
            </p>
          </div>
        </div>
        <p className="fignote">
          Every action also ships as a declarative Tx3 template (<span className="mono">tx3/main.tx3</span>) next to the MeshJS builders.
        </p>
      </div>
    </section>
  );
}

export function Security({ tests, repo }: { tests: number; repo: string }) {
  return (
    <section className="lsec" id="security" aria-labelledby="sec-h">
      <div className="wrap split">
        <div className="shead">
          <Label>Security</Label>
          <h2 id="sec-h">Attacked on purpose.</h2>
          <p>
            Each validator has a written specification with a threat model: steal, block others, halt, slow down. Every attack in it is a test
            that the validator must refuse.
          </p>
        </div>
        <div className="secgrid">
          <div className="bignum">
            <span className="num">{tests}</span>
            <span>on-chain tests, run against the validators themselves</span>
          </div>
          <div className="bignum">
            <span className="num">2</span>
            <span>review rounds on the validators, each closed with fixes and new attack tests</span>
          </div>
          <ul className="speclinks">
            {[
              ["market.md", "Market"],
              ["shares.md", "Shares"],
              ["book.md", "Book"],
              ["resolver.md", "Resolver and court"],
            ].map(([f, t]) => (
              <li key={f}>
                <a href={`${repo}/blob/main/spec/${f}`} target="_blank" rel="noreferrer">
                  <span>{t}</span>
                  <span className="mono dim">spec/{f} ↗</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

const TYPE: Record<string, string> = {
  TreasuryWithdrawals: "Treasury withdrawal",
  InfoAction: "Info action",
  ParameterChange: "Parameter change",
  HardForkInitiation: "Hard fork",
  NewConstitution: "Constitution",
  NoConfidence: "No confidence",
  NewCommittee: "Committee",
};

function GovRow({ a }: { a: GovAction }) {
  const yes = a.drepYesPct === null ? null : a.drepYesPct / 100;
  return (
    <li className="govrow">
      <div className="gmain">
        <span className="tag">{TYPE[a.type] ?? a.type}</span>
        <span className="gt">{a.title ?? short(a.id, 20, 8)}</span>
      </div>
      <div className="gnum">
        {a.withdrawal ? <span className="num">{ada(BigInt(a.withdrawal), 0)} ₳</span> : <span className="dim">no withdrawal</span>}
      </div>
      <div className="gvote">
        {yes === null ? (
          <span className="dim small">no votes yet</span>
        ) : (
          <>
            <span className="track" aria-hidden="true">
              <span className="fill" style={{ width: `${Math.min(100, yes * 100)}%` }} />
              {a.threshold !== null && <span className="notch" style={{ left: `${a.threshold * 100}%` }} />}
            </span>
            <span className="num small">
              DRep yes {pct(yes)}
              {a.threshold !== null ? ` · needs ${pct(a.threshold, 0)}` : " · signal only"}
            </span>
          </>
        )}
      </div>
      <div className="gexp num small muted">epoch {a.expiresEpoch}</div>
      <Link className="pill xs" href={`/create?action=${a.id}`}>
        Price it
      </Link>
    </li>
  );
}

export function LiveGovernance({ gov }: { gov: Governance }) {
  return (
    <section className="lsec" id="governance" aria-labelledby="gov-h">
      <div className="wrap">
        <div className="shead">
          <Label>Market candidates</Label>
          <h2 id="gov-h">Live on Cardano governance today.</h2>
          <p>
            Every governance action is a yes-or-no question with a deadline the ledger enforces. These are the live ones on mainnet right now;
            any of them becomes a market in one transaction.
          </p>
        </div>
        {gov.error ? (
          <p className="muted">{gov.error}</p>
        ) : (
          <>
            <ul className="govlist">
              {gov.actions.map((a) => (
                <GovRow key={a.id} a={a} />
              ))}
            </ul>
            <p className="fignote">
              Koios mainnet, epoch {gov.epoch}
              {gov.treasury ? ` · treasury ${ada(BigInt(gov.treasury), 0)} ₳` : ""}. The DRep share is the ledger&apos;s own tally (not-voted stake
              counts as no), not a Moiety price.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

export function Closing() {
  return (
    <section className="lsec closing" aria-labelledby="close-h">
      <div className="wrap">
        <svg width="56" height="56" viewBox="0 0 18 18" aria-hidden="true">
          <path d="M9 1.5a7.5 7.5 0 0 0 0 15z" fill="#d2f53c" />
          <path d="M9 1.5a7.5 7.5 0 0 1 0 15" fill="none" stroke="#d2f53c" strokeWidth=".6" />
        </svg>
        <h2 id="close-h">Pick a half.</h2>
        <div className="ctas">
          <Link className="pill go" href="/markets">
            Open the markets
          </Link>
          <Link className="pill" href="/create">
            Create a market
          </Link>
        </div>
      </div>
    </section>
  );
}
