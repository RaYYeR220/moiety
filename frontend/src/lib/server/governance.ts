// Live Cardano governance actions from Koios (mainnet). Koios answers without
// CORS, so this runs on the server; results are kept for ten minutes, and the
// titles (from each action's CIP-108 anchor) for as long as the process runs.

import { epochEnd, epochStart } from "../epochs";
import type { GovAction, Governance } from "../types";

const KOIOS = (process.env.GOVERNANCE_KOIOS_URL ?? "").trim().replace(/\/+$/, "") || "https://api.koios.rest/api/v1";
const IPFS_GATEWAY = (process.env.IPFS_GATEWAY ?? "").trim().replace(/\/+$/, "") || "https://gateway.pinata.cloud/ipfs";
const TTL_MS = 10 * 60_000;

type Row = Record<string, unknown>;

async function koios(path: string, params: Record<string, string>): Promise<Row[]> {
  const url = `${KOIOS}/${path}?${new URLSearchParams(params)}`;
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`Koios ${path}: HTTP ${res.status}`);
  return (await res.json()) as Row[];
}

const titles = new Map<string, string | null>();

/** The CIP-108 title behind an anchor URL, or null. */
async function anchorTitle(url: string | null): Promise<string | null> {
  if (!url) return null;
  if (titles.has(url)) return titles.get(url)!;
  const target = url.startsWith("ipfs://") ? `${IPFS_GATEWAY}/${url.slice(7)}` : url.startsWith("https://") ? url : null;
  if (!target) return null;
  try {
    const res = await fetch(target, { cache: "no-store", signal: AbortSignal.timeout(9_000) });
    if (!res.ok) return null;
    const doc = (await res.json()) as { body?: { title?: unknown } };
    const title = typeof doc?.body?.title === "string" ? doc.body.title.trim().slice(0, 200) : null;
    titles.set(url, title);
    return title;
  } catch {
    return null;
  }
}

/** The DRep threshold for an action type, from the epoch's parameters. */
function thresholdFor(type: string, params: Row | undefined): number | null {
  if (!params) return null;
  const n = (key: string) => (typeof params[key] === "number" ? (params[key] as number) : null);
  switch (type) {
    case "TreasuryWithdrawals":
      return n("dvt_treasury_withdrawal");
    case "ParameterChange":
      return n("dvt_p_p_economic_group");
    case "HardForkInitiation":
      return n("dvt_hard_fork_initiation");
    case "NewConstitution":
      return n("dvt_update_to_constitution");
    case "NoConfidence":
      return n("dvt_motion_no_confidence");
    case "NewCommittee":
      return n("dvt_committee_normal");
    default:
      return null;
  }
}

let cached: { at: number; value: Governance } | null = null;
let inflight: Promise<Governance> | null = null;

async function load(): Promise<Governance> {
  const [tip] = await koios("tip", {});
  const epoch = Number(tip?.epoch_no);
  if (!Number.isFinite(epoch)) throw new Error("Koios tip has no epoch");
  const [rows, paramRows, totals] = await Promise.all([
    koios("proposal_list", {
      select: "proposal_id,proposal_tx_hash,proposal_index,proposal_type,proposed_epoch,expiration,withdrawal,meta_url",
      ratified_epoch: "is.null",
      enacted_epoch: "is.null",
      dropped_epoch: "is.null",
      expired_epoch: "is.null",
      order: "proposed_epoch.desc",
    }),
    koios("epoch_params", {
      _epoch_no: String(epoch),
      select:
        "dvt_treasury_withdrawal,dvt_p_p_economic_group,dvt_hard_fork_initiation,dvt_update_to_constitution,dvt_motion_no_confidence,dvt_committee_normal",
    }).catch(() => [] as Row[]),
    koios("totals", { _epoch_no: String(epoch), select: "treasury" }).catch(() => [] as Row[]),
  ]);
  const params = paramRows[0];
  const actions: GovAction[] = await Promise.all(
    rows.slice(0, 12).map(async (row) => {
      const id = String(row.proposal_id);
      const [summary, title] = await Promise.all([
        koios("proposal_voting_summary", { _proposal_id: id })
          .then((r) => r[0])
          .catch(() => undefined),
        anchorTitle(typeof row.meta_url === "string" ? row.meta_url : null),
      ]);
      const withdrawals = Array.isArray(row.withdrawal) ? (row.withdrawal as { amount?: string }[]) : [];
      const total = withdrawals.reduce((t, w) => t + BigInt(w.amount ?? "0"), 0n);
      const type = String(row.proposal_type);
      const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
      return {
        id,
        tx: String(row.proposal_tx_hash),
        index: Number(row.proposal_index),
        type,
        title,
        proposedEpoch: Number(row.proposed_epoch),
        expiresEpoch: Number(row.expiration),
        withdrawal: withdrawals.length > 0 ? total.toString() : null,
        drepYesPct: summary ? num(summary.drep_yes_pct) : null,
        drepNoPct: summary ? num(summary.drep_no_pct) : null,
        drepVotes: {
          yes: Number(summary?.drep_yes_votes_cast ?? 0),
          no: Number(summary?.drep_no_votes_cast ?? 0),
          abstain: Number(summary?.drep_abstain_votes_cast ?? 0),
        },
        threshold: thresholdFor(type, params),
      };
    }),
  );
  return {
    epoch,
    epochStart: epochStart(epoch),
    epochEnd: epochEnd(epoch),
    treasury: typeof totals[0]?.treasury === "string" ? (totals[0].treasury as string) : null,
    actions,
    fetchedAt: Date.now(),
    error: null,
  };
}

/** Live governance actions, at most ten minutes old. Never throws. */
export async function governance(): Promise<Governance> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  inflight ??= load()
    .then((value) => {
      cached = { at: Date.now(), value };
      return value;
    })
    .catch((error: Error) => {
      if (cached) return cached.value;
      return {
        epoch: 0,
        epochStart: 0,
        epochEnd: 0,
        treasury: null,
        actions: [],
        fetchedAt: Date.now(),
        error: `Koios unavailable: ${error.message}`,
      };
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
