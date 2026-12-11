"use client";

import { type ReactNode, useState } from "react";

import { ada, duration, short } from "@/lib/format";

import { useConfig, useNow } from "./app/providers";

/** The brand's two halves: YES is the filled half, NO the hollow one. */
export function Half({ side, size = 12 }: { side: "yes" | "no" | "set"; size?: number }) {
  const r = size / 2 - 0.75;
  const c = size / 2;
  const left = `M${c} ${c - r}a${r} ${r} 0 0 0 0 ${2 * r}z`;
  const right = `M${c} ${c - r}a${r} ${r} 0 0 1 0 ${2 * r}`;
  if (side === "yes") {
    return (
      <svg className="half" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={c} cy={c} r={r} fill="currentColor" />
      </svg>
    );
  }
  if (side === "no") {
    return (
      <svg className="half" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={c} cy={c} r={r} fill="none" stroke="currentColor" strokeWidth="1.2" />
      </svg>
    );
  }
  return (
    <svg className="half" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <path d={left} fill="currentColor" />
      <path d={right} fill="none" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  );
}

export function Mark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" aria-hidden="true">
      <path d="M9 1.5a7.5 7.5 0 0 0 0 15z" fill="#e8ece6" />
      <path d="M9 1.5a7.5 7.5 0 0 1 0 15" fill="none" stroke="#e8ece6" strokeWidth="1" />
    </svg>
  );
}

export function Copy({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="pill xs quiet"
      aria-label={label ?? "Copy"}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1400);
        });
      }}
    >
      {done ? "Copied" : "Copy"}
    </button>
  );
}

/** A transaction hash, linked to the explorer when one is known. */
export function TxLink({ hash, label, head = 8, tail = 6 }: { hash: string; label?: ReactNode; head?: number; tail?: number }) {
  const { explorer } = useConfig();
  const text = label ?? <span className="mono">{short(hash, head, tail)}</span>;
  if (!explorer.tx) return <span title={hash}>{text}</span>;
  return (
    <a href={`${explorer.tx}${hash}`} target="_blank" rel="noreferrer" title={hash} className="txlink">
      {text}
      <span aria-hidden="true"> ↗</span>
    </a>
  );
}

export function AddrLink({ address, head = 12, tail = 6 }: { address: string; head?: number; tail?: number }) {
  const { explorer } = useConfig();
  const text = <span className="mono">{short(address, head, tail)}</span>;
  if (!explorer.address) return <span title={address}>{text}</span>;
  return (
    <a href={`${explorer.address}${address}`} target="_blank" rel="noreferrer" title={address} className="txlink">
      {text}
      <span aria-hidden="true"> ↗</span>
    </a>
  );
}

/** An amount of the market's collateral: ada for lovelace, base units otherwise. */
export function Amount({ value, lovelace = true, decimals = 6 }: { value: bigint; lovelace?: boolean; decimals?: number }) {
  return <span className="num">{lovelace ? `${ada(value, decimals)} ₳` : `${value.toString()} units`}</span>;
}

export function Countdown({ to, done }: { to: number; done?: ReactNode }) {
  const now = useNow(1000);
  if (now >= to) return <>{done ?? <span className="num">0s</span>}</>;
  return <span className="num">{duration(to - now)}</span>;
}

export const Skeleton = ({ w = 64 }: { w?: number }) => <span className="skeleton" style={{ width: w }} />;
