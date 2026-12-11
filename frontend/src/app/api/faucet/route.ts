// Funds the in-browser demo wallet with a little test ada. Enabled only when
// DEMO_FAUCET_MNEMONIC (a throwaway test-network wallet) is set, or on a local
// devnet through its admin API. Sends are rate-limited per address and per
// client, capped per day, and made one at a time.

import { NextRequest, NextResponse } from "next/server";

import { appNetwork, faucetLovelace, faucetMode, upstream } from "@/lib/server/config";
import { koiosAxios } from "@/lib/server/koios";

export const runtime = "nodejs";

const DAY_MS = 24 * 3600_000;
const PER_ADDRESS = 1;
const PER_CLIENT = 3;
const PER_DAY = 300;

const byAddress = new Map<string, number[]>();
const byClient = new Map<string, number[]>();
let sent: number[] = [];

const recent = (times: number[] | undefined, now: number) => (times ?? []).filter((t) => now - t < DAY_MS);

let queue: Promise<unknown> = Promise.resolve();
function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

async function sendWithWallet(address: string, lovelace: bigint): Promise<string> {
  const { BlockfrostProvider, MeshWallet, TxBuilder, output } = await import("@meshsdk/core");
  const target = upstream();
  if (!target.ok) throw new Error(target.problem);
  const projectId = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  let provider: InstanceType<typeof BlockfrostProvider>;
  if (target.upstream.kind === "koios") {
    // The same Blockfrost-shaped provider, its requests answered from Koios in
    // this process (as /api/chain answers the browser's).
    provider = new BlockfrostProvider("/api/chain");
    (provider as unknown as { _axiosInstance: unknown })._axiosInstance = koiosAxios(target.upstream);
  } else {
    provider =
      target.upstream.kind === "blockfrost" && projectId ? new BlockfrostProvider(projectId) : new BlockfrostProvider(target.upstream.base);
  }
  const words = (process.env.DEMO_FAUCET_MNEMONIC ?? "").trim().split(/\s+/);
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
  await wallet.init();
  const network = appNetwork();
  if (network === "devnet" || network === "mainnet") throw new Error("The faucet wallet serves public test networks only");
  const builder = new TxBuilder({ network, provider });
  const built = await builder.build([output({ address, value: { lovelace } })], { payer: wallet });
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function sendOnDevnet(address: string, lovelace: bigint): Promise<string | null> {
  const admin = (process.env.YACI_ADMIN_URL ?? "").trim().replace(/\/+$/, "");
  const res = await fetch(`${admin}/local-cluster/api/addresses/topup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address, adaAmount: Number(lovelace / 1_000_000n) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Devnet top-up failed: HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { txHash?: string; tx_hash?: string } | null;
  return body?.txHash ?? body?.tx_hash ?? null;
}

export async function GET() {
  return NextResponse.json({ enabled: faucetMode() !== null, lovelace: faucetLovelace().toString() });
}

export async function POST(req: NextRequest) {
  const mode = faucetMode();
  if (mode === null) return NextResponse.json({ error: "The demo faucet is off" }, { status: 404 });

  const body = (await req.json().catch(() => null)) as { address?: unknown } | null;
  const address = typeof body?.address === "string" ? body.address.trim() : "";
  if (!/^addr_test1[0-9a-z]{50,120}$/.test(address)) {
    return NextResponse.json({ error: "Send a test-network address (addr_test1…)" }, { status: 400 });
  }

  const now = Date.now();
  const client = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "local";
  const forAddress = recent(byAddress.get(address), now);
  const forClient = recent(byClient.get(client), now);
  sent = recent(sent, now);
  if (forAddress.length >= PER_ADDRESS) {
    return NextResponse.json({ error: "This address was funded in the last 24 hours" }, { status: 429 });
  }
  if (forClient.length >= PER_CLIENT) {
    return NextResponse.json({ error: "Faucet limit reached for today: try again tomorrow" }, { status: 429 });
  }
  if (sent.length >= PER_DAY) {
    return NextResponse.json({ error: "The faucet has paid out its daily budget" }, { status: 429 });
  }
  byAddress.set(address, [...forAddress, now]);
  byClient.set(client, [...forClient, now]);
  sent.push(now);

  const lovelace = faucetLovelace();
  try {
    const txHash = await serial(() => (mode === "devnet" ? sendOnDevnet(address, lovelace) : sendWithWallet(address, lovelace)));
    return NextResponse.json({ txHash, lovelace: lovelace.toString() });
  } catch (error) {
    // A failed send does not count against the caller.
    byAddress.set(address, forAddress);
    byClient.set(client, forClient);
    sent = sent.filter((t) => t !== now);
    return NextResponse.json({ error: `Faucet send failed: ${(error as Error).message}` }, { status: 502 });
  }
}
