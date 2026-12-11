"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { canRead, loadRuntime, useConfig } from "../app/providers";
import { Mark } from "../ui";
import { type FieldEvent, startField } from "./field";

type LiveBook = { yes: number; no: number; label: string } | null;

/** The best YES and NO bids of the most active live market, when the chain has one. */
function useLiveBook(): { book: LiveBook; ready: boolean } {
  const config = useConfig();
  const [state, setState] = useState<{ book: LiveBook; ready: boolean }>({ book: null, ready: true });
  useEffect(() => {
    if (!canRead(config)) return;
    let cancelled = false;
    const done = (book: LiveBook) => !cancelled && book && setState({ book, ready: true });
    // Read the book once the hero has painted; the field restarts on live prices.
    const timer = setTimeout(() => {
      void read();
    }, 1500);
    const read = () =>
      loadRuntime()
      .then(async (rt) => {
        const state = await rt.readProtocol(rt.chainProvider(), config.deployment!);
        const candidates = state.markets
          .filter((m) => m.phase === "open")
          .map((m) => ({ m, b: rt.bests(m.book) }))
          .filter(({ b }) => b.yesBid && b.noBid);
        const pick = candidates[0];
        if (!pick) return done(null);
        const unit = Number(pick.m.ref.datum.unit);
        const read = await rt.readQuestion(config.deployment!.scripts.market.hash + pick.m.id, pick.m.ref.datum.question);
        const label =
          read.status === "verified"
            ? read.doc.question.length > 60
              ? `${read.doc.question.slice(0, 58).trimEnd()}…`
              : read.doc.question
            : `market ${pick.m.id.slice(0, 8)}`;
        done({ yes: Number(pick.b.yesBid!.datum.price) / unit, no: Number(pick.b.noBid!.datum.price) / unit, label });
      })
      .catch(() => done(null));
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [config]);
  return state;
}

export function Hero({ proof, liveCount }: { proof: string; liveCount: number }) {
  const config = useConfig();
  const host = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const claim = useRef<HTMLDivElement>(null);
  const seam = useRef<HTMLDivElement>(null);
  const cursor = useRef<HTMLDivElement>(null);
  const [ev, setEv] = useState<FieldEvent>({
    html: "YES bid <b>0.62</b> + NO bid <b>0.40</b> = 1.02 → 100 sets minted · 2.00 ₳ to the matcher",
    live: false,
  });
  const [out, setOut] = useState(false);
  const [on, setOn] = useState(false);
  const { book, ready } = useLiveBook();

  useEffect(() => {
    const t = setTimeout(() => setOn(true), 60);
    const fail = setTimeout(() => document.documentElement.classList.add("rv-done"), 1600);
    return () => {
      clearTimeout(t);
      clearTimeout(fail);
    };
  }, []);

  useEffect(() => {
    if (!ready || !host.current || !canvas.current || !claim.current || !seam.current || !cursor.current) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let swap: ReturnType<typeof setTimeout> | null = null;
    const stop = startField({
      canvas: canvas.current,
      host: host.current,
      claim: claim.current,
      seam: seam.current,
      cursor: cursor.current,
      reduce,
      book,
      onEvent: (e) => {
        if (reduce) return setEv(e);
        setOut(true);
        if (swap) clearTimeout(swap);
        swap = setTimeout(() => {
          setEv(e);
          setOut(false);
        }, 280);
      },
    });
    const fonts = document.fonts;
    void fonts?.ready.then(() => window.dispatchEvent(new Event("resize")));
    return () => {
      stop();
      if (swap) clearTimeout(swap);
    };
  }, [ready, book]);

  return (
    <section className={`hero${on ? " on" : ""}`} ref={host} id="top">
      <canvas
        ref={canvas}
        className="field"
        aria-label="YES bids drift down to their price, NO bids rise to theirs. Where they meet at the seam, a fresh YES and NO pair is minted. Click to drop a YES bid at that height."
      />
      <div className="scrim" aria-hidden="true" />

      <header className="lhead">
        <div className="wrap nav">
          <Link className="brand" href="/" aria-label="Moiety home">
            <Mark />
            Moiety
          </Link>
          <nav className="links" aria-label="Primary">
            <Link href="/markets">Markets</Link>
            <a href="#settled">Resolution</a>
            <Link href="/protocol">Protocol</Link>
            <a href={`${config.repoUrl}/tree/main/spec`} target="_blank" rel="noreferrer">
              Docs
            </a>
          </nav>
          <div className="right">
            <Link className="pill sm" href="/markets">
              Open app
            </Link>
          </div>
        </div>
      </header>

      <div className="claim">
        <div className="wrap claimbox" ref={claim}>
          <span className="chip rv">
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M6 1a5 5 0 0 0 0 10z" fill="#d2f53c" />
              <path d="M6 1a5 5 0 0 1 0 10" fill="none" stroke="#8b948d" />
            </svg>
            Prediction markets on Cardano governance
          </span>
          <h1 className="rv">Two bids make a market.</h1>
          <p className="sub rv">
            Moiety prices Cardano&apos;s governance votes. When a YES bid and a NO bid add up to 1&nbsp;₳ or more, anyone mints the pair from
            fresh ada and keeps the difference.
          </p>
          <div className="ctas rv">
            <Link className="pill go" href="/markets">
              Open the markets
            </Link>
            <Link className="pill" href="/protocol">
              Read the protocol
            </Link>
          </div>
          <div className="proof rv">
            <i />
            {proof}
            {liveCount > 0 && <span className="dim"> · {liveCount} live governance actions to price</span>}
          </div>
        </div>
      </div>

      <div className="seam" ref={seam} aria-live="polite">
        <div className="wrap">
          <div className="lab up">
            <em>YES bids</em> settle at their price · click to drop one
          </div>
          <div className="read">
            <span className={`ev${out ? " out" : ""}`} dangerouslySetInnerHTML={{ __html: ev.html }} />
            <span className={`tag${ev.live ? " solid" : " lit"}`}>{ev.live ? `live · ${config.networkLabel.toLowerCase()}` : config.network === "preprod" ? "preprod demo" : "illustrative"}</span>
          </div>
          <div className="lab dn">
            <em>NO bids</em> rise to theirs
          </div>
        </div>
      </div>
      <div className="cursor" ref={cursor} aria-hidden="true" />
    </section>
  );
}
