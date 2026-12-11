"use client";

import { ada, bps, duration } from "@/lib/format";

import { canRead, useConfig } from "../app/providers";
import { useSettings } from "../market/hooks";

// The protocol's own numbers: read from the live Settings UTxO when the app
// can reach it, else the values the deployment tooling launches it with.
const DEFAULTS = { feeBps: 200, bond: 10_000_000n, liveness: 7_200_000, courtWindow: 432_000_000, creationFee: 2_000_000n };

export function useFigures() {
  const config = useConfig();
  const settings = useSettings();
  const live = canRead(config) && settings?.params ? settings.params : null;
  const p = live ?? DEFAULTS;
  return {
    live: live !== null,
    fee: bps(p.feeBps),
    feeBps: p.feeBps,
    bond: `${ada(p.bond)} ₳`,
    liveness: duration(p.liveness),
    courtWindow: duration(p.courtWindow),
    creationFee: `${ada(p.creationFee)} ₳`,
    winner: `${ada(1_000_000n - (1_000_000n * BigInt(p.feeBps)) / 10_000n)} ₳`,
  };
}

export function Fig({ k }: { k: keyof Omit<ReturnType<typeof useFigures>, "live" | "feeBps"> }) {
  const f = useFigures();
  return <span className="num">{f[k]}</span>;
}

export function FigSource() {
  const f = useFigures();
  const config = useConfig();
  return (
    <span className="figsrc">
      {f.live ? `Live from the Settings UTxO on ${config.networkLabel}` : "The values Settings launches with"}
    </span>
  );
}
