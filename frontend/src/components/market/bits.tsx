"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import type { MarketView } from "@/lib/chain/read";
import { ada, prob } from "@/lib/format";
import { toProb } from "@/lib/math";

import { useConfig } from "../app/providers";

export const OUTCOME_LABEL: Record<string, string> = { YesWins: "YES", NoWins: "NO", Invalid: "Invalid" };

export function PhaseTag({ market }: { market: MarketView }) {
  const { phase, settlement } = market;
  if (phase === "resolved")
    return (
      <span className="tag lit">
        <span className="dot" />
        Resolved · {OUTCOME_LABEL[settlement ?? ""] ?? "?"}
      </span>
    );
  if (phase === "expired") return <span className="tag warn">Expired · Invalid</span>;
  if (phase === "closed") {
    const disputed = market.assertions.some((a) => a.datum.status.kind === "Disputed");
    const proposed = market.assertions.length > 0;
    return <span className={`tag${disputed ? " warn" : ""}`}>{disputed ? "Disputed" : proposed ? "Proposed" : "Closed"}</span>;
  }
  return (
    <span className="tag">
      <span className="dot" style={{ color: "var(--c3)" }} />
      Trading
    </span>
  );
}

/** A price as "0.62" with its collateral amount beneath, or a dash. */
export function Price({ price, unit, lovelace = true, sub = true }: { price: bigint | null | undefined; unit: bigint; lovelace?: boolean; sub?: boolean }) {
  if (price === null || price === undefined) return <span className="dim">–</span>;
  return (
    <span className="price">
      <span className="num">{prob(toProb(price, unit))}</span>
      {sub && <span className="num sub">{lovelace ? `${ada(price, 4)} ₳` : price.toString()}</span>}
    </span>
  );
}

/** Renders children only when the app can read a deployment; otherwise says why. */
export function ChainGate({ children }: { children: ReactNode }) {
  const config = useConfig();
  if (!config.providerReady) {
    return (
      <div className="notice bad">
        <div>
          <b>The chain is not connected.</b> {config.providerProblem}. The provider is set on the server; see frontend/.env.example.
        </div>
      </div>
    );
  }
  if (!config.deployment) {
    return (
      <div className="notice">
        <div>
          <b>{config.deploymentProblem}.</b> Markets appear here once the protocol is deployed on {config.networkLabel}:{" "}
          <span className="mono">just -f off-chain/Justfile deploy</span> writes the record this app reads.{" "}
          <Link href="/protocol" className="ul">
            How it is deployed
          </Link>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}

export const isLovelace = (m: MarketView) => m.ref.datum.collateral.policy === "" && m.ref.datum.collateral.name === "";

export function collateralLabel(m: MarketView): string {
  return isLovelace(m) ? "ada" : `${m.ref.datum.collateral.policy.slice(0, 8)}…`;
}
