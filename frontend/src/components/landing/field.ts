// The hero's price seam: YES bids (filled discs) drift down to the height of
// their price, NO bids (rings) rise to theirs, and where a YES bid and a NO bid
// add up to one unit or more they fuse at the seam into a fresh complete set
// (one filled half, one hollow half) that travels off to the right. A click
// drops a YES bid at that height: it rests, or crosses and mints.
//
// Plain canvas 2D. The seam sits low (about 80% of the hero), and discs fade
// near the headline so the text reads cleanly.

export type FieldEvent = { html: string; live: boolean; force?: boolean };

export type FieldOptions = {
  canvas: HTMLCanvasElement;
  host: HTMLElement;
  /** The headline block: discs dim behind it, mints stay clear of it. */
  claim: HTMLElement;
  /** The element positioned on the seam (labels). */
  seam: HTMLElement;
  cursor: HTMLElement;
  reduce: boolean;
  onEvent: (e: FieldEvent) => void;
  /** Real best bids (fractions of a unit), when a live market has them. */
  book?: { yes: number; no: number; label: string } | null;
};

/** Question text comes from chain metadata: it is shown as text, never markup. */
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const IV = "232,236,230";
const MU = "139,148,141";
const CH = "210,245,60";
const SIZES = [20, 25, 40, 50, 60, 80, 100, 100, 120, 150, 200];

type Bid = {
  side: "y" | "n";
  d: number;
  size: number;
  x: number;
  vx: number;
  j: number;
  r: number;
  born: number;
  dur: number;
  mine: number;
  busy?: number;
};
type Agg = { side: "y" | "n"; price: number; oPrice: number; size: number; x: number; o: Bid; t: number; dur: number; from: number; meet: number; mine: boolean };
type MintedSet = { x: number; y: number; t: number; lt: number };
type Fx = { x: number; y: number; t: number };

export function startField(opt: FieldOptions): () => void {
  const { canvas: cv, host, claim, seam: seamEl, cursor: cur, reduce } = opt;
  const ctx = cv.getContext("2d");
  if (!ctx) return () => undefined;

  let W = 0;
  let H = 0;
  let T = 0;
  let B = 0;
  let F = 1;
  // The text box (for the quiet zone), in hero coordinates.
  let tx0 = 0;
  let tx1 = 0;
  let ty0 = 0;
  let ty1 = 0;
  let seed = 29;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const ease = (t: number) => 1 - Math.pow(1 - t, 3);
  const inout = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const r2 = (v: number) => Math.round(v * 100) / 100;

  const live = opt.book ?? null;
  const book = { y: live ? r2(live.yes) : 0.62, n: live ? r2(live.no) : 0.37, dy: 0, dn: 0 };
  if (book.y + book.n >= 1) book.n = r2(0.99 - book.y);
  book.dy = book.y;
  book.dn = book.n;

  let yes: Bid[] = [];
  let no: Bid[] = [];
  let sets: MintedSet[] = [];
  let fx: Fx[] = [];
  let agg: Agg[] = [];
  const start = performance.now();
  let nextEv = start + 900;
  let nextDrift = start + 5200;
  let nextRest = 0;
  let hov: { x: number; y: number } | null = null;
  let raf = 0;

  const yOfYes = (p: number) => T + p * F;
  const yOfNo = (q: number) => B - q * F;
  const seamY = () => (yOfYes(book.dy) + yOfNo(book.dn)) / 2;

  function mk(side: "y" | "n", now: number, delay: number): Bid {
    let u = rnd();
    while (!u) u = rnd();
    const d = rnd() < 0.13 ? 0 : Math.min(0.55, Math.round(-Math.log(u) * 0.058 * 100) / 100);
    const size = SIZES[Math.floor(rnd() * SIZES.length)]!;
    return {
      side,
      d,
      size,
      x: rnd() * W,
      vx: (rnd() - 0.5) * 6,
      j: (rnd() - 0.5) * 1.2,
      r: size >= 150 ? 2.1 : size >= 80 ? 1.7 : size >= 40 ? 1.35 : 1.05,
      born: now + delay,
      dur: delay === 0 ? 2600 + rnd() * 1800 : 900 + rnd() * 500,
      mine: 0,
    };
  }

  function populate(now: number) {
    // Quieter than the first study: about a third of a disc per pixel of width.
    const n = Math.round(Math.min(640, Math.max(140, W * 0.34)));
    yes = [];
    no = [];
    for (let i = 0; i < n; i++) {
      yes.push(mk("y", now, reduce ? -1e5 : 300 + rnd() * 600));
      no.push(mk("n", now, reduce ? -1e5 : 300 + rnd() * 600));
    }
  }

  function layout() {
    const r = host.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const oldW = W;
    W = r.width;
    H = r.height;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cb = claim.getBoundingClientRect();
    tx0 = cb.left - r.left;
    tx1 = cb.right - r.left;
    ty0 = cb.top - r.top;
    ty1 = cb.bottom - r.top;
    // The seam sits low: about 80% of the hero, and always clear of the proof line.
    const S = Math.max(ty1 + (W < 760 ? 44 : 72), H * (W < 760 ? 0.84 : 0.8));
    B = H;
    const p = book.y;
    T = (S - p * B) / (1 - p);
    F = B - T;
    if (!yes.length || Math.abs(oldW - W) > 200) populate(performance.now());
    placeSeam();
  }

  function placeSeam() {
    seamEl.style.transform = `translateY(${seamY()}px)`;
  }

  /** Discs dim inside an ellipse around the headline. */
  function quiet(x: number, y: number): number {
    const cx = (tx0 + tx1) / 2;
    const cy = (ty0 + ty1) / 2;
    const rx = Math.max(160, (tx1 - tx0) / 2 + 40);
    const ry = Math.max(120, (ty1 - ty0) / 2 + 36);
    const dx = (x - cx) / rx;
    const dy = (y - cy) / ry;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const k = Math.min(1, Math.max(0, (dist - 0.8) / 0.5));
    return 0.12 + 0.88 * k * k * (3 - 2 * k);
  }

  let evAt = 0;
  function setEv(e: FieldEvent) {
    const now = performance.now();
    if (!e.force && now - evAt < 3200) return;
    evAt = now;
    opt.onEvent(e);
  }

  function best(arr: Bid[], x: number, maxD: number, near: boolean) {
    let bi = -1;
    let bs = 1e12;
    const now = performance.now();
    arr.forEach((o, i) => {
      if (o.busy || o.born > now || o.d > maxD) return;
      const s = near ? Math.abs(o.x - x) + o.d * 2000 : o.d * 1e6 + Math.abs(o.x - x);
      if (s < bs) {
        bs = s;
        bi = i;
      }
    });
    return bi;
  }

  function mint(now: number, side: "y" | "n", k: number, size: number, mine?: { x: number; y: number; p: number }) {
    const zoneL = Math.max(40, tx0 + 40);
    const zoneR = Math.min(W - 40, tx1 - 40);
    const x = mine ? mine.x : zoneL + rnd() * Math.max(1, zoneR - zoneL);
    const opp = side === "y" ? no : yes;
    const oBook = side === "y" ? book.n : book.y;
    const maxD = mine ? r2(mine.p + oBook - 1) + 1e-9 : Infinity;
    const oi = best(opp, x, maxD, !!mine);
    if (oi < 0) return false;
    const o = opp[oi]!;
    o.busy = 1;
    const oPrice = r2(oBook - o.d);
    const price = mine ? mine.p : r2(1 - oPrice + k * 0.01);
    const sy = seamY();
    agg.push({
      side,
      price,
      oPrice,
      size,
      x: o.x,
      o,
      t: now,
      dur: mine ? 650 : 1500,
      from: side === "y" ? (mine ? mine.y : Math.max(-6, sy - 260)) : Math.min(H + 6, sy + 200),
      meet: sy + (rnd() - 0.5) * 2,
      mine: !!mine,
    });
    return true;
  }

  function fuse(a: Agg, now: number) {
    const yP = a.side === "y" ? a.price : a.oPrice;
    const nP = a.side === "y" ? a.oPrice : a.price;
    const sum = r2(yP + nP);
    const gain = r2(sum - 1) * a.size;
    fx.push({ x: a.x, y: a.meet, t: now });
    sets.push({ x: a.x, y: a.meet, t: now + 240, lt: 0 });
    const who = a.mine ? "whoever matches it, maybe you" : "the matcher";
    setEv({
      html: `${a.mine ? "Your " : ""}YES bid <b>${yP.toFixed(2)}</b> + NO bid <b>${nP.toFixed(2)}</b> = ${sum.toFixed(2)} → ${a.size} sets minted · ${gain.toFixed(2)} ₳ to ${who}`,
      live: false,
      force: a.mine,
    });
    const arr = a.side === "y" ? no : yes;
    const i = arr.indexOf(a.o);
    if (i >= 0) arr[i] = mk(a.o.side, now, 400);
  }

  function schedule(now: number) {
    if (now < nextEv) return;
    nextEv = now + 620 + rnd() * 760;
    const r = rnd();
    if (r < 0.45) mint(now, "y", 1 + Math.floor(rnd() * 3), SIZES[Math.floor(rnd() * SIZES.length)]!);
    else if (r < 0.9) mint(now, "n", 1 + Math.floor(rnd() * 3), SIZES[Math.floor(rnd() * SIZES.length)]!);
  }

  function churn(now: number) {
    if (now < nextRest) return;
    nextRest = now + 110 + rnd() * 140;
    const s = rnd() < 0.5 ? "y" : "n";
    const arr = s === "y" ? yes : no;
    const i = Math.floor(rnd() * arr.length);
    if (!arr[i] || arr[i]!.busy || arr[i]!.mine) return;
    arr[i] = mk(s, now, 0);
  }

  function drift(now: number) {
    if (live || now < nextDrift) return;
    nextDrift = now + 5200 + rnd() * 3000;
    const sums = [0.97, 0.98, 0.99, 0.99];
    const s = sums[Math.floor(rnd() * sums.length)]!;
    const ny = r2(Math.min(0.64, Math.max(0.59, book.y + (rnd() < 0.5 ? -0.01 : 0.01))));
    book.y = ny;
    book.n = r2(s - ny);
  }

  function update(now: number, dt: number) {
    book.dy += (book.y - book.dy) * Math.min(1, dt / 900);
    book.dn += (book.n - book.dn) * Math.min(1, dt / 900);
    placeSeam();
    if (reduce) return;
    schedule(now);
    drift(now);
    churn(now);
    for (const o of yes) if (!o.busy) wrapX(o, dt);
    for (const o of no) if (!o.busy) wrapX(o, dt);
  }
  function wrapX(o: Bid, dt: number) {
    o.x += (o.vx * dt) / 1000;
    if (o.x < -4) o.x += W + 8;
    if (o.x > W + 4) o.x -= W + 8;
  }

  function drawField(now: number) {
    const c = ctx!;
    c.lineWidth = 0.9;
    for (const o of no) {
      if (o.busy) continue;
      let y = yOfNo(book.dn - o.d) + o.j;
      if (o.born > -1e4) {
        let k = (now - o.born) / o.dur;
        if (k < 0) continue;
        k = k > 1 ? 1 : inout(k);
        y = B + 6 + (y - B - 6) * k;
      }
      const a = (0.2 + 0.56 * Math.exp(-o.d / 0.06)) * quiet(o.x, y);
      c.strokeStyle = `rgba(${MU},${a})`;
      c.beginPath();
      c.arc(o.x, y, o.r + 0.8, 0, 6.2832);
      c.stroke();
    }
    for (const o of yes) {
      if (o.busy) continue;
      let y = yOfYes(book.dy - o.d) + o.j;
      if (o.born > -1e4) {
        let k = (now - o.born) / o.dur;
        if (k < 0) continue;
        k = k > 1 ? 1 : inout(k);
        const top = Math.min(T, 0) - 6;
        y = top + (y - top) * k;
      }
      const a = (0.18 + 0.64 * Math.exp(-o.d / 0.06)) * quiet(o.x, y);
      if (o.mine && now - o.mine < 6000) {
        c.strokeStyle = `rgba(${CH},${1 - (now - o.mine) / 6000})`;
        c.beginPath();
        c.arc(o.x, y, 5, 0, 6.2832);
        c.stroke();
      }
      c.fillStyle = `rgba(${IV},${o.mine ? 0.95 : a})`;
      c.beginPath();
      c.arc(o.x, y, o.r, 0, 6.2832);
      c.fill();
    }
    const sy = seamY();
    const g = c.createLinearGradient(0, 0, W, 0);
    g.addColorStop(0, `rgba(${CH},.02)`);
    g.addColorStop(0.3, `rgba(${CH},.2)`);
    g.addColorStop(1, `rgba(${CH},.28)`);
    c.strokeStyle = g;
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(0, Math.round(sy) + 0.5);
    c.lineTo(W, Math.round(sy) + 0.5);
    c.stroke();
  }

  function drawAgg(now: number) {
    const c = ctx!;
    agg = agg.filter((a) => {
      const k = Math.min(1, (now - a.t) / a.dur);
      const e = inout(k);
      const y = a.from + (a.meet - a.from) * e;
      const tl = Math.min(150, Math.abs(y - a.from));
      c.globalAlpha = Math.min(1, k * 5) * Math.max(0.35, quiet(a.x, y));
      const g = c.createLinearGradient(0, y, 0, a.side === "y" ? y - tl : y + tl);
      g.addColorStop(0, `rgba(${a.side === "y" ? IV : MU},.75)`);
      g.addColorStop(1, `rgba(${a.side === "y" ? IV : MU},0)`);
      c.strokeStyle = g;
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(a.x, y);
      c.lineTo(a.x, a.side === "y" ? y - tl : y + tl);
      c.stroke();
      if (a.side === "y") {
        c.fillStyle = `rgba(${IV},1)`;
        c.beginPath();
        c.arc(a.x, y, 2.4, 0, 6.2832);
        c.fill();
      } else {
        c.strokeStyle = `rgba(${IV},1)`;
        c.lineWidth = 1.2;
        c.beginPath();
        c.arc(a.x, y, 3, 0, 6.2832);
        c.stroke();
      }
      const o = a.o;
      const oy0 = a.side === "y" ? yOfNo(book.dn - o.d) + o.j : yOfYes(book.dy - o.d) + o.j;
      const lean = Math.max(0, (k - 0.6) / 0.4);
      const oy = oy0 + (a.meet - oy0) * inout(lean);
      if (a.side === "y") {
        c.strokeStyle = `rgba(${MU},1)`;
        c.lineWidth = 1;
        c.beginPath();
        c.arc(o.x, oy, 2.4, 0, 6.2832);
        c.stroke();
      } else {
        c.fillStyle = `rgba(${IV},1)`;
        c.beginPath();
        c.arc(o.x, oy, 2, 0, 6.2832);
        c.fill();
      }
      c.globalAlpha = 1;
      if (k >= 1) {
        fuse(a, now);
        return false;
      }
      return true;
    });
  }

  function drawSet(x: number, y: number, fade: number) {
    const c = ctx!;
    c.fillStyle = `rgba(16,20,18,${fade})`;
    c.beginPath();
    c.arc(x, y, 5.6, 0, 6.2832);
    c.fill();
    c.fillStyle = `rgba(${CH},${fade})`;
    c.beginPath();
    c.arc(x, y, 5, Math.PI / 2, Math.PI * 1.5);
    c.fill();
    c.strokeStyle = `rgba(${CH},${fade})`;
    c.lineWidth = 1.2;
    c.beginPath();
    c.arc(x, y, 5, -Math.PI / 2, Math.PI / 2);
    c.stroke();
  }

  function drawSets(now: number) {
    const c = ctx!;
    const sy = seamY();
    sets = sets.filter((s) => {
      const dt = now - s.t;
      if (dt < 0) {
        c.fillStyle = `rgba(${CH},1)`;
        c.beginPath();
        c.arc(s.x, s.y, 3.6, 0, 6.2832);
        c.fill();
        return true;
      }
      const v = 22 + 118 * ease(Math.min(1, dt / 5000));
      s.x += v * (s.lt ? (now - s.lt) / 1000 : 0);
      s.lt = now;
      s.y += (sy - s.y) * 0.08;
      if (s.x > W + 20) return false;
      const fade = s.x > W - 160 ? Math.max(0, (W + 20 - s.x) / 180) : 1;
      const tl = Math.min(190, dt * 0.12);
      const g = c.createLinearGradient(s.x - tl, 0, s.x, 0);
      g.addColorStop(0, `rgba(${CH},0)`);
      g.addColorStop(1, `rgba(${CH},${0.85 * fade})`);
      c.strokeStyle = g;
      c.lineWidth = 1.5;
      c.beginPath();
      c.moveTo(s.x - tl, s.y);
      c.lineTo(s.x - 6, s.y);
      c.stroke();
      c.strokeStyle = `rgba(${CH},${0.28 * fade})`;
      c.lineWidth = 1;
      c.beginPath();
      c.arc(s.x, s.y, 9, 0, 6.2832);
      c.stroke();
      drawSet(s.x, s.y, fade);
      return true;
    });
  }

  function drawFx(now: number) {
    const c = ctx!;
    fx = fx.filter((f) => {
      const k = (now - f.t) / 300;
      if (k >= 1) return false;
      c.strokeStyle = `rgba(${CH},${1 - k})`;
      c.lineWidth = 1;
      c.beginPath();
      c.arc(f.x, f.y, 4 + ease(k) * 20, 0, 6.2832);
      c.stroke();
      c.fillStyle = `rgba(246,255,214,${1 - k})`;
      c.beginPath();
      c.arc(f.x, f.y, 4, 0, 6.2832);
      c.fill();
      return true;
    });
  }

  function drawHover() {
    if (!hov) return;
    const c = ctx!;
    const y = hov.y;
    const p = (y - T) / F;
    if (p <= 0 || p >= 1) return;
    const g = c.createLinearGradient(0, 0, W, 0);
    g.addColorStop(0, `rgba(${IV},0)`);
    g.addColorStop(0.5, `rgba(${IV},.16)`);
    g.addColorStop(1, `rgba(${IV},0)`);
    c.strokeStyle = g;
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(0, Math.round(y) + 0.5);
    c.lineTo(W, Math.round(y) + 0.5);
    c.stroke();
  }

  let last = performance.now();
  function frame(now: number) {
    const dt = Math.min(64, now - last);
    last = now;
    update(now, dt);
    ctx!.clearRect(0, 0, W, H);
    drawField(now);
    drawAgg(now);
    drawSets(now);
    drawFx(now);
    drawHover();
    raf = requestAnimationFrame(frame);
  }

  function still() {
    // Reduced motion: one quiet frame, redrawn only when something changes.
    ctx!.clearRect(0, 0, W, H);
    drawField(performance.now());
    drawSet(W * 0.62, seamY(), 1);
    drawHover();
  }

  const priceAt = (y: number) => Math.round(((y - T) / F) * 100) / 100;

  const onMove = (e: PointerEvent) => {
    const r = host.getBoundingClientRect();
    const y = e.clientY - r.top;
    const x = e.clientX - r.left;
    const p = priceAt(y);
    if (p <= 0.02 || p >= 0.98) {
      hov = null;
      cur.classList.remove("on");
      if (reduce) still();
      return;
    }
    hov = { x, y };
    const cross = p + book.n >= 1 - 1e-9;
    cur.textContent = `YES ${p.toFixed(2)} ↔ NO ${(1 - p).toFixed(2)}${cross ? " · crosses, mints" : " · rests"}`;
    cur.style.left = `${Math.min(W - 230, x + 14)}px`;
    cur.style.top = `${y - 30}px`;
    cur.classList.add("on");
    if (reduce) still();
  };
  const onLeave = () => {
    hov = null;
    cur.classList.remove("on");
    if (reduce) still();
  };
  const onClick = (e: MouseEvent) => {
    const r = host.getBoundingClientRect();
    const y = e.clientY - r.top;
    const x = e.clientX - r.left;
    const p = priceAt(y);
    if (p <= 0.02 || p >= 0.98) return;
    const now = performance.now();
    if (p + book.n >= 1 - 1e-9) {
      const sum = r2(p + book.n);
      if (reduce) {
        setEv({
          html: `Your YES bid <b>${p.toFixed(2)}</b> + NO bid <b>${book.n.toFixed(2)}</b> = ${sum.toFixed(2)} → 100 sets minted · ${(r2(sum - 1) * 100).toFixed(2)} ₳ to whoever matches it, maybe you`,
          live: false,
          force: true,
        });
        return;
      }
      if (!mint(now, "y", 0, 100, { x, y: Math.min(y, seamY() - 40), p })) {
        setEv({ html: `Your YES bid <b>${p.toFixed(2)}</b> is waiting for a NO bid to free up`, live: false, force: true });
      }
    } else {
      const o = mk("y", now, reduce ? -1e5 : 0);
      o.d = Math.max(0, r2(book.y - p));
      o.x = x;
      o.vx = 0;
      o.mine = now;
      o.dur = 600;
      o.r = 2;
      yes.push(o);
      setEv({
        html: `Your YES bid <b>${p.toFixed(2)}</b> rests in the book · it fills against a NO bid of <b>${r2(1 - p).toFixed(2)}</b> or more`,
        live: false,
        force: true,
      });
      if (reduce) still();
    }
  };
  const onResize = () => {
    layout();
    if (reduce) still();
  };

  cv.addEventListener("pointermove", onMove);
  cv.addEventListener("pointerleave", onLeave);
  cv.addEventListener("click", onClick);
  window.addEventListener("resize", onResize);

  layout();
  if (live) {
    setEv({
      html: `YES bid <b>${r2(live.yes).toFixed(2)}</b> + NO bid <b>${r2(live.no).toFixed(2)}</b> = ${r2(live.yes + live.no).toFixed(2)}${live.yes + live.no >= 1 ? " · anyone can match it" : ""} · ${escapeHtml(live.label)}`,
      live: true,
      force: true,
    });
    // Let the live quote stand a while before the illustrative fills resume.
    evAt = performance.now() + 6000;
  }
  if (reduce) {
    still();
  } else {
    const n0 = W < 760 ? 3 : 6;
    for (let i = 0; i < n0; i++) {
      const x = W * (0.18 + (i * 0.7) / n0) + rnd() * 40;
      sets.push({ x, y: seamY(), t: performance.now() - 2000 - i * 900, lt: 0 });
    }
    raf = requestAnimationFrame(frame);
  }

  return () => {
    cancelAnimationFrame(raf);
    cv.removeEventListener("pointermove", onMove);
    cv.removeEventListener("pointerleave", onLeave);
    cv.removeEventListener("click", onClick);
    window.removeEventListener("resize", onResize);
  };
}
