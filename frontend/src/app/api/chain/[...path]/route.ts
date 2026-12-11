// Server-side proxy to the chain provider. The browser talks to /api/chain/*
// in the Blockfrost API shape (Mesh's BlockfrostProvider pointed at this
// route); the route adds the provider key and forwards the call, so the key
// never reaches the browser. With CARDANO_NETWORK=devnet it forwards to the
// local Yaci Store (INDEXER_URL) instead. With no key at all it answers from
// Koios (KOIOS_URL), translating each request (lib/server/koios.ts).
//
// Only the endpoints the app and the Moiety SDK use are forwarded: Mesh's
// BlockfrostProvider (UTxOs by address and by asset, transaction UTxOs, the
// latest block, protocol parameters, reference-script CBOR, submit,
// evaluate), the question-document readback (asset history and transaction
// metadata) and asset supplies.

import { NextRequest, NextResponse } from "next/server";

import { upstream } from "@/lib/server/config";
import { koiosAnswer } from "@/lib/server/koios";

const HEX = "[a-f0-9]";
const BECH32 = "[a-z0-9_]+";

const GET_ALLOWED: RegExp[] = [
  new RegExp(`^addresses/${BECH32}$`),
  new RegExp(`^addresses/${BECH32}/utxos$`),
  new RegExp(`^addresses/${BECH32}/utxos/(lovelace|${HEX}{56,120})$`),
  new RegExp(`^addresses/${BECH32}/transactions$`),
  new RegExp(`^assets/${HEX}{56,120}$`),
  new RegExp(`^assets/${HEX}{56,120}/(history|addresses|transactions)$`),
  new RegExp(`^assets/policy/${HEX}{56}$`),
  new RegExp(`^txs/${HEX}{64}$`),
  new RegExp(`^txs/${HEX}{64}/(utxos|metadata|redeemers|cbor)$`),
  /^epochs\/(latest|\d+)$/,
  /^epochs\/(latest|\d+)\/parameters$/,
  /^blocks\/latest$/,
  new RegExp(`^blocks/(${HEX}{64}|\\d+)$`),
  /^genesis$/,
  new RegExp(`^scripts/${HEX}{56}(/cbor|/json)?$`),
  new RegExp(`^accounts/${BECH32}(/addresses)?$`),
];

const POST_ALLOWED: RegExp[] = [/^tx\/submit$/, /^utils\/txs\/evaluate(\/utxos)?$/];

/** Query parameters passed through (paging); every other one is dropped. */
const QUERY_ALLOWED = new Set(["page", "count", "order"]);

// Immutable answers are kept for a while so repeated reads do not spend the
// provider's request budget.
const IMMUTABLE: RegExp[] = [
  new RegExp(`^scripts/${HEX}{56}`),
  new RegExp(`^txs/${HEX}{64}/(metadata|utxos|cbor)$`),
  /^genesis$/,
];
const SHORT: RegExp[] = [/^epochs\/latest\/parameters$/, /^epochs\/\d+\/parameters$/];

type Cached = { at: number; status: number; type: string; body: ArrayBuffer };
const cache = new Map<string, Cached>();
const CACHE_LIMIT = 2000;

function ttlFor(path: string): number {
  if (IMMUTABLE.some((p) => p.test(path))) return 24 * 3600_000;
  if (SHORT.some((p) => p.test(path))) return 60_000;
  return 0;
}

// A per-client request budget (token bucket): bursts of 60, 15 per second.
const buckets = new Map<string, { tokens: number; at: number }>();
function allow(client: string): boolean {
  const now = Date.now();
  const b = buckets.get(client) ?? { tokens: 60, at: now };
  b.tokens = Math.min(60, b.tokens + ((now - b.at) / 1000) * 15);
  b.at = now;
  if (b.tokens < 1) {
    buckets.set(client, b);
    return false;
  }
  b.tokens -= 1;
  buckets.set(client, b);
  if (buckets.size > 5000) buckets.clear();
  return true;
}

const clientOf = (req: NextRequest): string =>
  req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "local";

async function forward(req: NextRequest, segments: string[]): Promise<NextResponse> {
  const target = upstream();
  if (!target.ok) return NextResponse.json({ error: target.problem }, { status: 503 });
  const path = segments.join("/");
  const allowed = req.method === "POST" ? POST_ALLOWED : GET_ALLOWED;
  if (!allowed.some((pattern) => pattern.test(path))) {
    return NextResponse.json({ error: `Endpoint not allowed: ${req.method} ${path}` }, { status: 404 });
  }
  if (!allow(clientOf(req))) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429, headers: { "retry-after": "2" } });
  }

  const query = new URLSearchParams();
  for (const [key, value] of req.nextUrl.searchParams) {
    if (QUERY_ALLOWED.has(key) && /^[a-z0-9]{1,8}$/i.test(value)) query.set(key, value);
  }
  const search = query.size > 0 ? `?${query}` : "";
  const key = `${path}${search}`;

  const ttl = req.method === "GET" ? ttlFor(path) : 0;
  if (ttl > 0) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) {
      return new NextResponse(hit.body.slice(0), { status: hit.status, headers: { "content-type": hit.type } });
    }
  }

  const { base, headers: auth, kind } = target.upstream;
  const headers: Record<string, string> = { ...auth };
  const contentType = req.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;
  const init: RequestInit = { method: req.method, headers, cache: "no-store", signal: AbortSignal.timeout(30_000) };
  if (req.method === "POST") init.body = Buffer.from(await req.arrayBuffer());

  let res: Response;
  try {
    res =
      kind === "koios"
        ? await koiosAnswer(target.upstream, req.method, path, query, init.body ? new Uint8Array(init.body as Buffer) : null)
        : await fetch(`${base}/${path}${search}`, init);
  } catch (error) {
    return NextResponse.json({ error: `Provider unreachable: ${(error as Error).message}` }, { status: 502 });
  }
  // "Not found" is an answer, not a failure: an address nobody has used holds
  // no UTxOs, and the app's own reads (marked x-soft-404) get it as data.
  if (res.status === 404 && req.method === "GET") {
    if (/^addresses\/[^/]+\/utxos/.test(path)) {
      return NextResponse.json([], { headers: { "cache-control": "no-store" } });
    }
    if (req.headers.get("x-soft-404")) {
      return NextResponse.json({ notFound: true }, { headers: { "cache-control": "no-store" } });
    }
  }
  const body = await res.arrayBuffer();
  const type = res.headers.get("content-type") ?? "application/json";
  if (ttl > 0 && res.status === 200) {
    if (cache.size >= CACHE_LIMIT) cache.clear();
    cache.set(key, { at: Date.now(), status: res.status, type, body: body.slice(0) });
  }
  return new NextResponse(body, { status: res.status, headers: { "content-type": type, "cache-control": "no-store" } });
}

type Ctx = { params: Promise<{ path: string[] }> };

export async function GET(req: NextRequest, ctx: Ctx) {
  return forward(req, (await ctx.params).path);
}

export async function POST(req: NextRequest, ctx: Ctx) {
  return forward(req, (await ctx.params).path);
}
