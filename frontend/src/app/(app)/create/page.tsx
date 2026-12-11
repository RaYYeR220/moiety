import type { Metadata } from "next";

import { CreateMarket } from "@/components/app/create";
import { governance } from "@/lib/server/governance";

export const metadata: Metadata = { title: "Create a market" };

export default async function CreatePage({ searchParams }: { searchParams: Promise<{ action?: string }> }) {
  const [gov, query] = await Promise.all([governance(), searchParams]);
  return <CreateMarket governance={gov} preselect={typeof query.action === "string" ? query.action : null} />;
}
