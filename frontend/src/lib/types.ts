// Shapes shared by the server and the browser.

import type { Deployment } from "moiety-off-chain";

export type AppNetwork = "preprod" | "preview" | "mainnet" | "devnet";

export type Explorer = {
  /** Prefix a transaction hash is appended to, or null when no explorer is known. */
  tx: string | null;
  address: string | null;
  token: string | null;
};

/** What the server tells the browser about the chain it reads and the deployment it uses. */
export type AppConfig = {
  network: AppNetwork;
  networkLabel: string;
  deployment: Deployment | null;
  /** Why there is no deployment, when there is none. */
  deploymentProblem: string | null;
  /** Whether /api/chain can reach a provider. */
  providerReady: boolean;
  providerProblem: string | null;
  explorer: Explorer;
  faucet: { enabled: boolean; lovelace: string };
  repoUrl: string;
  tests: { onChain: number };
};

/** A live (or recent) Cardano governance action, from Koios mainnet. */
export type GovAction = {
  id: string;
  tx: string;
  index: number;
  type: string;
  title: string | null;
  proposedEpoch: number;
  /** Koios `expiration`: the action is ratified as this epoch starts at the latest, or expires then. */
  expiresEpoch: number;
  /** Treasury withdrawal amount in lovelace (decimal string), if any. */
  withdrawal: string | null;
  drepYesPct: number | null;
  drepNoPct: number | null;
  drepVotes: { yes: number; no: number; abstain: number };
  /** The DRep ratification threshold for this action type, as a fraction, or null (info actions). */
  threshold: number | null;
};

export type Governance = {
  epoch: number;
  epochEnd: number;
  epochStart: number;
  treasury: string | null;
  actions: GovAction[];
  fetchedAt: number;
  error: string | null;
};
