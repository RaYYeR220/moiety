"use client";

import type { MarketRef } from "moiety-off-chain";
import { useEffect, useState } from "react";

import type { QuestionRead } from "@/lib/chain/questions";
import type { AppConfig } from "@/lib/types";
import { marketNft, shareUnitOf } from "@/lib/units";

import { loadRuntime, useConfig } from "../app/providers";

/** The verified question document of a market. */
export function useQuestion(market: MarketRef | null | undefined): QuestionRead | null {
  const config = useConfig();
  const [read, setRead] = useState<QuestionRead | null>(null);
  const id = market?.id;
  const hash = market?.datum.question;
  useEffect(() => {
    if (!id || !hash || !config.deployment) return;
    let cancelled = false;
    void loadRuntime()
      .then((rt) => rt.readQuestion(marketNft(config.deployment!, id), hash))
      .then((r) => !cancelled && setRead(r));
    return () => {
      cancelled = true;
    };
  }, [id, hash, config.deployment]);
  return read;
}

/** A market's title: its verified question, else a neutral label with its id. */
export function titleOf(read: QuestionRead | null, id: string): string {
  if (read?.status === "verified") return read.doc.question;
  return `Market ${id.slice(0, 10)}`;
}

/** YES and NO supplies of a market, polled. */
export function useSupply(config: AppConfig, id: string | undefined, refreshKey: number) {
  const [supply, setSupply] = useState<{ yes: bigint | null; no: bigint | null } | null>(null);
  useEffect(() => {
    if (!id || !config.deployment) return;
    let cancelled = false;
    const load = () =>
      loadRuntime()
        .then((rt) =>
          Promise.all([rt.supplyOf(shareUnitOf(config.deployment!, "Yes", id)), rt.supplyOf(shareUnitOf(config.deployment!, "No", id))]),
        )
        .then(([yes, no]) => !cancelled && setSupply({ yes, no }))
        .catch(() => undefined);
    void load();
    const t = setInterval(load, 20_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [id, config.deployment, refreshKey]);
  return supply;
}

/** The first-mint transaction of an asset (market creation, an assertion). */
export function useMintTx(unit: string | null): string | null {
  const [tx, setTx] = useState<string | null>(null);
  useEffect(() => {
    if (!unit) return;
    let cancelled = false;
    void loadRuntime()
      .then((rt) => rt.mintTxOf(unit))
      .then((h) => !cancelled && setTx(h));
    return () => {
      cancelled = true;
    };
  }, [unit]);
  return tx;
}

type SettingsRead = Awaited<ReturnType<Awaited<ReturnType<typeof loadRuntime>>["settingsOf"]>>;

/** The live Settings instance: what new markets snapshot, and whether the protocol is paused. */
export function useSettings(): SettingsRead | undefined {
  const config = useConfig();
  const [settings, setSettings] = useState<SettingsRead | undefined>(undefined);
  useEffect(() => {
    if (!config.deployment || !config.providerReady) return;
    let cancelled = false;
    void loadRuntime()
      .then((rt) => rt.settingsOf(config.deployment!))
      .then((s) => !cancelled && setSettings(s));
    return () => {
      cancelled = true;
    };
  }, [config.deployment, config.providerReady]);
  return settings;
}
