"use client";

// App-wide state in the browser: the server's configuration, one shared read
// of the protocol (polled while a page needs it), the connected wallet, and
// the transaction tray. The Mesh/SDK runtime loads on first use.

import type { BuiltTx } from "@meshsdk/core";
import type { Moiety } from "moiety-off-chain";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { ConnectedWallet, Holdings, InstalledWallet } from "@/lib/chain/runtime";
import type { ProtocolState } from "@/lib/chain/read";
import type { AppConfig } from "@/lib/types";

type Runtime = typeof import("@/lib/chain/runtime");
let runtimePromise: Promise<Runtime> | null = null;
/** The Mesh/SDK runtime, loaded once. */
export const loadRuntime = (): Promise<Runtime> => (runtimePromise ??= import("@/lib/chain/runtime"));

// ---------------------------------------------------------------- config

const ConfigContext = createContext<AppConfig | null>(null);

export function useConfig(): AppConfig {
  const config = useContext(ConfigContext);
  if (!config) throw new Error("useConfig outside AppProviders");
  return config;
}

/** Whether the app can read chain state at all. */
export const canRead = (c: AppConfig) => c.providerReady && c.deployment !== null;

// ---------------------------------------------------------------- the protocol read

type ProtocolSnapshot = { state: ProtocolState | null; error: string | null; loading: boolean; at: number };

class ProtocolStore {
  snapshot: ProtocolSnapshot = { state: null, error: null, loading: false, at: 0 };
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  constructor(private config: AppConfig) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };
  get = () => this.snapshot;
  private emit(next: Partial<ProtocolSnapshot>) {
    this.snapshot = { ...this.snapshot, ...next };
    this.listeners.forEach((l) => l());
  }
  private start() {
    void this.refresh();
  }
  private stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  refresh = async () => {
    if (!canRead(this.config) || this.running) return;
    this.running = true;
    if (this.timer) clearTimeout(this.timer);
    this.emit({ loading: true });
    try {
      const rt = await loadRuntime();
      const state = await rt.readProtocol(rt.chainProvider(), this.config.deployment!);
      this.emit({ state, error: null, loading: false, at: Date.now() });
    } catch (error) {
      this.emit({ error: (error as Error).message, loading: false });
    } finally {
      this.running = false;
      if (this.listeners.size > 0) {
        const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
        this.timer = setTimeout(() => void this.refresh(), hidden ? 60_000 : 12_000);
      }
    }
  };
}

const ProtocolContext = createContext<ProtocolStore | null>(null);

const EMPTY: ProtocolSnapshot = { state: null, error: null, loading: false, at: 0 };

/** The protocol state, polled while the calling component is mounted. */
export function useProtocol(): ProtocolSnapshot & { refresh: () => Promise<void> } {
  const store = useContext(ProtocolContext);
  if (!store) throw new Error("useProtocol outside AppProviders");
  const snapshot = useSyncExternalStore(store.subscribe, store.get, () => EMPTY);
  return { ...snapshot, refresh: store.refresh };
}

// ---------------------------------------------------------------- wallet

type WalletState = {
  wallet: ConnectedWallet | null;
  connecting: string | null;
  error: string | null;
  holdings: Holdings | null;
  installed: InstalledWallet[];
};

type WalletApi = WalletState & {
  connect: (id: string) => Promise<void>;
  disconnect: () => void;
  /** Scan for installed wallets and reconnect the last one (called by the wallet button). */
  init: () => void;
  refreshHoldings: () => Promise<void>;
  client: () => Promise<Moiety>;
  networkMismatch: boolean;
};

const WalletContext = createContext<WalletApi | null>(null);

export function useWallet(): WalletApi {
  const api = useContext(WalletContext);
  if (!api) throw new Error("useWallet outside AppProviders");
  return api;
}

const LAST_WALLET = "moiety.wallet";

// ---------------------------------------------------------------- transactions

export type TxStep = "build" | "sign" | "submit" | "confirm" | "done" | "error";

export type TxItem = { id: number; label: string; step: TxStep; txHash?: string; error?: string; at: number };

type TxApi = {
  items: TxItem[];
  /**
   * Build, sign, submit and wait for a transaction. Resolves with its hash
   * once it is on chain, or null when it failed (the tray shows why).
   */
  run: (label: string, build: (moiety: Moiety) => Promise<BuiltTx | { built: BuiltTx }>) => Promise<string | null>;
  dismiss: (id: number) => void;
};

const TxContext = createContext<TxApi | null>(null);

export function useTx(): TxApi {
  const api = useContext(TxContext);
  if (!api) throw new Error("useTx outside AppProviders");
  return api;
}

/** A readable message from a build, wallet or submit error. */
export function errorText(error: unknown): string {
  if (error instanceof Error) {
    // The ledger's or the provider's own words sit in the cause chain.
    const parts: string[] = [];
    let e: unknown = error;
    for (let depth = 0; e && depth < 4; depth++) {
      const err = e as { message?: unknown; info?: unknown; data?: unknown; cause?: unknown };
      for (const piece of [err.message, err.info, typeof err.data === "string" ? err.data : undefined]) {
        if (typeof piece === "string" && piece && !parts.some((p) => p.includes(piece))) parts.push(piece);
      }
      e = err.cause;
    }
    return parts.join(" · ").slice(0, 900) || error.name;
  }
  if (error && typeof error === "object") {
    const e = error as { info?: string; message?: string; code?: number };
    if (e.info) return e.info;
    if (e.message) return e.message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

// ---------------------------------------------------------------- provider

export function AppProviders({ config, children }: { config: AppConfig; children: ReactNode }) {
  const store = useMemo(() => new ProtocolStore(config), [config]);

  const [wallet, setWallet] = useState<WalletState>({
    wallet: null,
    connecting: null,
    error: null,
    holdings: null,
    installed: [],
  });
  const walletRef = useRef<ConnectedWallet | null>(null);

  const refreshHoldings = useCallback(async () => {
    const w = walletRef.current;
    if (!w || !config.providerReady) return;
    try {
      const rt = await loadRuntime();
      const holdings = await rt.holdings(w, config.deployment);
      if (walletRef.current === w) setWallet((s) => ({ ...s, holdings }));
    } catch {
      // keep the last holdings
    }
  }, [config]);

  const connect = useCallback(
    async (id: string) => {
      setWallet((s) => ({ ...s, connecting: id, error: null }));
      try {
        const rt = await loadRuntime();
        const w = id === "demo" ? await rt.connectDemo() : await rt.connectCip30(id);
        walletRef.current = w;
        localStorage.setItem(LAST_WALLET, id);
        setWallet((s) => ({ ...s, wallet: w, connecting: null, holdings: null }));
        void refreshHoldings();
      } catch (error) {
        setWallet((s) => ({ ...s, connecting: null, error: errorText(error) }));
      }
    },
    [refreshHoldings],
  );

  const disconnect = useCallback(() => {
    walletRef.current = null;
    localStorage.removeItem(LAST_WALLET);
    setWallet((s) => ({ ...s, wallet: null, holdings: null, error: null }));
  }, []);

  // Installed CIP-30 wallets (injected after load), and the last wallet used.
  const initialized = useRef(false);
  const init = useCallback(() => {
    if (initialized.current) return;
    initialized.current = true;
    void loadRuntime().then((rt) => {
      const scan = () => setWallet((s) => ({ ...s, installed: rt.installedWallets() }));
      scan();
      setTimeout(scan, 800);
      setTimeout(scan, 2500);
      const last = localStorage.getItem(LAST_WALLET);
      if (last && !walletRef.current) void connect(last);
    });
  }, [connect]);

  useEffect(() => {
    if (!wallet.wallet) return;
    const t = setInterval(() => void refreshHoldings(), 20_000);
    return () => clearInterval(t);
  }, [wallet.wallet, refreshHoldings]);

  const client = useCallback(async () => {
    const w = walletRef.current;
    if (!w) throw new Error("Connect a wallet first");
    const rt = await loadRuntime();
    return rt.client(config, w);
  }, [config]);

  const walletApi = useMemo<WalletApi>(
    () => ({
      ...wallet,
      connect,
      disconnect,
      init,
      refreshHoldings,
      client,
      networkMismatch: wallet.wallet !== null && wallet.wallet.networkId !== (config.network === "mainnet" ? 1 : 0),
    }),
    [wallet, connect, disconnect, init, refreshHoldings, client, config.network],
  );

  // Transactions.
  const [items, setItems] = useState<TxItem[]>([]);
  const nextId = useRef(1);
  const update = (id: number, patch: Partial<TxItem>) =>
    setItems((list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));

  const run = useCallback<TxApi["run"]>(
    async (label, build) => {
      const id = nextId.current++;
      setItems((list) => [...list.slice(-3), { id, label, step: "build", at: Date.now() }]);
      try {
        const rt = await loadRuntime();
        const moiety = await client();
        const built = rt.builtOf(await build(moiety));
        update(id, { step: "sign", txHash: built.txHash });
        await built.sign();
        update(id, { step: "submit" });
        await built.submit();
        update(id, { step: "confirm" });
        await rt.awaitTx(built.txHash);
        update(id, { step: "done" });
        setTimeout(() => setItems((list) => list.filter((i) => i.id !== id)), 14_000);
        void store.refresh();
        void refreshHoldings();
        return built.txHash;
      } catch (error) {
        update(id, { step: "error", error: errorText(error) });
        return null;
      }
    },
    [client, store, refreshHoldings],
  );

  const txApi = useMemo<TxApi>(
    () => ({ items, run, dismiss: (id) => setItems((list) => list.filter((i) => i.id !== id)) }),
    [items, run],
  );

  return (
    <ConfigContext.Provider value={config}>
      <ProtocolContext.Provider value={store}>
        <WalletContext.Provider value={walletApi}>
          <TxContext.Provider value={txApi}>{children}</TxContext.Provider>
        </WalletContext.Provider>
      </ProtocolContext.Provider>
    </ConfigContext.Provider>
  );
}

/** A clock that ticks every `ms` (for countdowns). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
