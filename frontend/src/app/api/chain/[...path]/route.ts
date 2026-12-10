// Server-side proxy to the chain provider. The browser talks to /api/chain/*
// with the Blockfrost API shape; this route adds the provider key and forwards
// the call, so the key stays on the server.

import { NextRequest, NextResponse } from "next/server";

const NETWORKS = new Set(["preprod", "preview", "mainnet"]);

function upstream(): { base: string; headers: Record<string, string> } | null {
  const network = process.env.CARDANO_NETWORK ?? "preprod";
  if (!NETWORKS.has(network)) return null;
  const demeter = (process.env.DEMETER_API_KEY ?? "").trim();
  if (demeter) {
    return {
      base: `https://${demeter}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`,
      headers: {},
    };
  }
  const blockfrost = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  if (blockfrost) {
    return {
      base: `https://cardano-${network}.blockfrost.io/api/v0`,
      headers: { project_id: blockfrost },
    };
  }
  return null;
}

// Only the read and submit endpoints the app uses are forwarded.
const ALLOWED = [
  /^addresses\/[a-z0-9_]+\/utxos(\/[a-z0-9]+)?$/,
  /^addresses\/[a-z0-9_]+$/,
  /^assets\/[a-f0-9]+(\/addresses|\/history)?$/,
  /^txs\/[a-f0-9]{64}(\/utxos|\/metadata|\/redeemers)?$/,
  /^txs\/[a-f0-9]{64}\/cbor$/,
  /^tx\/submit$/,
  /^utils\/txs\/evaluate(\/utxos)?$/,
  /^epochs\/latest(\/parameters)?$/,
  /^blocks\/latest$/,
  /^genesis$/,
  /^scripts\/[a-f0-9]{56}(\/cbor|\/json)?$/,
  /^accounts\/[a-z0-9_]+(\/addresses)?$/,
];

async function forward(req: NextRequest, path: string[]): Promise<NextResponse> {
  const target = upstream();
  if (!target) {
    return NextResponse.json(
      { error: "No provider key configured: set DEMETER_API_KEY or BLOCKFROST_PROJECT_ID in frontend/.env.local" },
      { status: 503 },
    );
  }
  const joined = path.join("/");
  if (!ALLOWED.some((pattern) => pattern.test(joined))) {
    return NextResponse.json({ error: `Endpoint not allowed: ${joined}` }, { status: 404 });
  }
  const url = `${target.base}/${joined}${req.nextUrl.search}`;
  const headers: Record<string, string> = { ...target.headers };
  const contentType = req.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;
  const init: RequestInit = { method: req.method, headers, cache: "no-store" };
  if (req.method === "POST") init.body = Buffer.from(await req.arrayBuffer());
  const res = await fetch(url, init);
  const body = await res.arrayBuffer();
  return new NextResponse(body, {
    status: res.status,
    headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
  });
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  return forward(req, (await ctx.params).path);
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  return forward(req, (await ctx.params).path);
}
