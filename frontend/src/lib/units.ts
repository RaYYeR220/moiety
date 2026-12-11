// Asset units of a deployment, as plain strings (the SDK derives the same:
// deployment.ts `marketNftUnit`, `shareUnit`). Kept here so components can
// name assets without loading the transaction stack.

import type { Deployment } from "moiety-off-chain";

export const marketNft = (d: Deployment, market: string): string => d.scripts.market.hash + market;

export const shareUnitOf = (d: Deployment, side: "Yes" | "No", market: string): string =>
  d.scripts.shares.hash + (side === "Yes" ? "01" : "02") + market;

export const assertionNft = (d: Deployment, assertion: string): string | null =>
  d.resolver ? d.resolver.hash + assertion : null;
