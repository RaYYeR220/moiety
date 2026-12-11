"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { ada, short } from "@/lib/format";

import { Copy, Mark, TxLink } from "../ui";
import { errorText, loadRuntime, useConfig, useTx, useWallet } from "./providers";

const LINKS = [
  { href: "/markets", label: "Markets" },
  { href: "/portfolio", label: "Portfolio" },
  { href: "/create", label: "Create" },
  { href: "/protocol", label: "Protocol" },
];

function NavLinks({ className }: { className: string }) {
  const path = usePathname();
  return (
    <nav className={className} aria-label="App">
      {LINKS.map((l) => (
        <Link key={l.href} href={l.href} aria-current={path === l.href || path.startsWith(`${l.href}/`) ? "page" : undefined}>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}

export function AppBar() {
  const config = useConfig();
  const ok = config.providerReady && config.deployment !== null;
  return (
    <header className="appbar">
      <div className="wrap">
        <Link className="brand" href="/" aria-label="Moiety home">
          <Mark />
          Moiety
        </Link>
        <NavLinks className="navlinks" />
        <div className="right">
          <span className={`netbadge${ok ? "" : " off"}`} title={config.providerProblem ?? config.deploymentProblem ?? undefined}>
            <i />
            {config.networkLabel}
          </span>
          <WalletButton />
        </div>
      </div>
      <div className="wrap mnav">
        <NavLinks className="mobile-nav" />
      </div>
    </header>
  );
}

function WalletButton() {
  const config = useConfig();
  const w = useWallet();
  const [open, setOpen] = useState(false);
  const [faucet, setFaucet] = useState<{ state: "idle" | "busy" | "done" | "error"; text?: string; tx?: string }>({ state: "idle" });
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => w.init(), [w]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const fund = async () => {
    if (!w.wallet) return;
    setFaucet({ state: "busy", text: "Sending test ada…" });
    try {
      const res = await fetch("/api/faucet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: w.wallet.address }),
      });
      const body = (await res.json()) as { txHash?: string | null; lovelace?: string; error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setFaucet({ state: "busy", text: "Waiting for the block…", tx: body.txHash ?? undefined });
      const rt = await loadRuntime();
      if (body.txHash) await rt.awaitTx(body.txHash).catch(() => undefined);
      else await new Promise((r) => setTimeout(r, 4000));
      await w.refreshHoldings();
      setFaucet({ state: "done", text: `${ada(BigInt(body.lovelace ?? "0"))} ₳ received`, tx: body.txHash ?? undefined });
    } catch (error) {
      setFaucet({ state: "error", text: errorText(error) });
    }
  };

  if (!w.wallet) {
    return (
      <div className="walletbox" ref={box}>
        <button type="button" className="pill sm solid" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {w.connecting ? "Connecting…" : "Connect"}
        </button>
        {open && (
          <div className="menu" role="menu">
            {w.installed.length > 0 ? (
              w.installed.map((iw) => (
                <button
                  key={iw.id}
                  type="button"
                  role="menuitem"
                  className="item"
                  onClick={() => {
                    setOpen(false);
                    void w.connect(iw.id);
                  }}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={iw.icon} alt="" />
                  {iw.name}
                </button>
              ))
            ) : (
              <p className="note">No Cardano browser wallet found. Install one (Lace, Eternl, …) set to {config.networkLabel}, or use the demo wallet.</p>
            )}
            <div className="sep" />
            <button
              type="button"
              role="menuitem"
              className="item"
              onClick={() => {
                setOpen(false);
                void w.connect("demo");
              }}
            >
              <span className="demo-dot" aria-hidden="true" />
              <span>
                Demo wallet
                <span className="block muted small">A throwaway {config.networkLabel.toLowerCase()} wallet kept in this browser</span>
              </span>
            </button>
          </div>
        )}
        {w.error && !open && <p className="walleterr">{w.error}</p>}
      </div>
    );
  }

  const { wallet, holdings } = w;
  return (
    <div className="walletbox" ref={box}>
      <button type="button" className="pill sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {wallet.kind === "demo" ? <span className="demo-dot" aria-hidden="true" /> : null}
        <span className="num">{holdings ? `${ada(holdings.lovelace, 2)} ₳` : short(wallet.address, 8, 4)}</span>
      </button>
      {open && (
        <div className="menu" role="menu">
          <div className="note">
            {wallet.kind === "demo" ? (
              <>
                <b className="ink">Demo wallet</b> · a throwaway {config.networkLabel.toLowerCase()} wallet whose keys live in this
                browser&apos;s storage. Test ada only.
              </>
            ) : (
              <>
                <b className="ink">{wallet.name}</b> · {config.networkLabel}
              </>
            )}
          </div>
          {w.networkMismatch && <p className="note bad">This wallet is on another network. Switch it to {config.networkLabel}.</p>}
          <div className="item static">
            <span className="mono small" title={wallet.address}>
              {short(wallet.address, 14, 8)}
            </span>
            <Copy text={wallet.address} label="Copy address" />
          </div>
          {holdings && (
            <div className="item static">
              <span className="muted">Balance</span>
              <span className="num">{ada(holdings.lovelace)} ₳</span>
            </div>
          )}
          {wallet.kind === "demo" && config.faucet.enabled && (
            <>
              <button type="button" className="item" onClick={() => void fund()} disabled={faucet.state === "busy"}>
                Get {ada(BigInt(config.faucet.lovelace))} test ₳
              </button>
              {faucet.text && (
                <p className={`note${faucet.state === "error" ? " bad" : ""}`}>
                  {faucet.text} {faucet.tx && <TxLink hash={faucet.tx} />}
                </p>
              )}
            </>
          )}
          {wallet.kind === "demo" && !config.faucet.enabled && (
            <p className="note">
              Fund it from the {config.networkLabel} faucet: copy the address above and paste it at docs.cardano.org/cardano-testnets/tools/faucet.
            </p>
          )}
          <div className="sep" />
          <button
            type="button"
            className="item"
            onClick={() => {
              setOpen(false);
              w.disconnect();
            }}
          >
            Disconnect
          </button>
        </div>
      )}
    </div>
  );
}

export function TxTray() {
  const { items, dismiss } = useTx();
  if (items.length === 0) return null;
  const order = ["build", "sign", "submit", "confirm", "done"];
  const label: Record<string, string> = {
    build: "Building the transaction",
    sign: "Sign in your wallet",
    submit: "Submitting",
    confirm: "Waiting for the block",
    done: "On chain",
    error: "Refused",
  };
  return (
    <div className="txtray" aria-live="polite">
      {items.map((i) => {
        const at = order.indexOf(i.step);
        return (
          <div key={i.id} className={`txcard${i.step === "error" ? " bad" : ""}`}>
            <div className="row">
              <b className="ink">{i.label}</b>
              <button type="button" className="pill xs quiet" onClick={() => dismiss(i.id)} aria-label="Dismiss">
                ✕
              </button>
            </div>
            <div className="row muted">
              <span>{label[i.step]}</span>
              {i.txHash && i.step !== "build" && i.step !== "sign" && <TxLink hash={i.txHash} />}
            </div>
            {i.step !== "error" && (
              <div className="steps" aria-hidden="true">
                {order.map((s, k) => (
                  <i key={s} className={k <= at ? "on" : ""} />
                ))}
              </div>
            )}
            {i.error && <p className="err">{i.error}</p>}
          </div>
        );
      })}
    </div>
  );
}

export function Footer() {
  const config = useConfig();
  return (
    <footer className="foot">
      <div className="wrap">
        <span>
          Moiety · prediction markets on Cardano · {config.networkLabel}
        </span>
        <nav aria-label="Footer">
          <Link href="/markets">Markets</Link>
          <Link href="/protocol">Protocol</Link>
          <a href={`${config.repoUrl}/tree/main/spec`} target="_blank" rel="noreferrer">
            Specification
          </a>
          <a href={config.repoUrl} target="_blank" rel="noreferrer">
            Source
          </a>
        </nav>
      </div>
    </footer>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <>
      <AppBar />
      <main id="main">{children}</main>
      <Footer />
      <TxTray />
    </>
  );
}
