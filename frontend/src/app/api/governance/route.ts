import { NextResponse } from "next/server";

import { governance } from "@/lib/server/governance";

export const dynamic = "force-dynamic";

/** Live Cardano governance actions (Koios mainnet), cached on the server. */
export async function GET() {
  const value = await governance();
  return NextResponse.json(value, { headers: { "cache-control": "public, max-age=60" } });
}
