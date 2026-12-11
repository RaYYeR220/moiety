#!/usr/bin/env node
// Print the deployment record as Markdown tables (script hashes, addresses,
// policy ids, reference-script UTxOs and the deployment transactions), with
// explorer links. The README's deployment section is this script's output.
//
//   node scripts/deployment-table.mjs [../deployments/preprod.json]

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const path = resolve(process.argv[2] ?? "../deployments/preprod.json");
const d = JSON.parse(readFileSync(path, "utf8"));
const explorer = { preprod: "https://preprod.cardanoscan.io", preview: "https://preview.cardanoscan.io", mainnet: "https://cardanoscan.io" }[d.network];
if (!explorer) throw new Error(`No explorer for network ${d.network}`);

const short = (s, n = 10) => `${s.slice(0, n)}…${s.slice(-6)}`;
const tx = (h) => `[${short(h)}](${explorer}/transaction/${h})`;
const ref = (r) => (r ? `[${short(r.txHash)}#${r.outputIndex}](${explorer}/transaction/${r.txHash}?tab=utxo)` : "—");
const addr = (a) => `[${short(a, 16)}](${explorer}/address/${a})`;
const policy = (p) => `[\`${p}\`](${explorer}/tokenPolicy/${p})`;
const code = (s) => `\`${s}\``;

const rows = [];
const script = (name, role, s, isPolicy) =>
  rows.push([name, role, isPolicy ? policy(s.hash) : code(s.hash), addr(s.address), ref(s.reference)]);

script("market", "market NFTs (policy) and markets (address)", d.scripts.market, true);
script("shares", "YES/NO shares (policy) and collateral vaults (address)", d.scripts.shares, true);
script("book", "resting orders", d.scripts.book, false);
if (d.resolver) script("resolver", "assertion NFTs (policy), assertions and the court seat (address), withdraw-0", d.resolver, true);
if (d.court) {
  script("court: yes wins", "ruling receipts (policy), DAO effect", d.court.yesWins, true);
  script("court: no wins", "ruling receipts (policy), DAO effect", d.court.noWins, true);
  script("court: invalid", "ruling receipts (policy), DAO effect", d.court.invalid, true);
}
if (d.dao) {
  script("DAO stake (ContractsLibrary)", "stake positions", d.dao.stake, true);
  script("DAO proposal (ContractsLibrary)", "court polls", d.dao.proposal, true);
  script("DAO vote (ContractsLibrary)", "votes", d.dao.vote, false);
}

const out = [];
out.push(`Network: **${d.network}**. Plutus ${d.blueprint.plutusVersion}, Aiken ${d.blueprint.compiler}.`, "");
out.push("| Validator | Holds / mints | Script hash (= policy id where it mints) | Address | Reference script |");
out.push("|---|---|---|---|---|");
for (const r of rows) out.push(`| ${r.join(" | ")} |`);
out.push("");
out.push("| Instance | Policy id | Token name | Address |");
out.push("|---|---|---|---|");
out.push(`| Moiety Settings (ContractsLibrary \`settings_typed\`) | ${policy(d.settings.policyId)} | \`${d.settings.tokenName}\` | ${addr(d.settings.address)} |`);
if (d.dao) {
  out.push(`| Court DAO Settings (ContractsLibrary) | ${policy(d.dao.settings.policyId)} | \`${d.dao.settings.tokenName}\` | ${addr(d.dao.settings.address)} |`);
  out.push(`| Demo court token (test networks only) | ${policy(d.dao.token.policy)} | \`${d.dao.token.name}\` | — |`);
  if (d.dao.seat) out.push(`| Court seat (stake position owned by the resolver) | ${policy(d.dao.stake.hash)} | \`${short(d.dao.seat.name, 16)}\` | ${addr(d.dao.stake.address)} |`);
}
out.push(`| Reference-script holder (no spending path) | — | — | ${addr(d.referenceHolder.address)} |`);
out.push("");
const txs = d.transactions;
// What each recorded court transaction did, read from the record itself.
const referenceTxs = new Set(
  [d.resolver, d.court?.yesWins, d.court?.noWins, d.court?.invalid, d.dao?.stake, d.dao?.proposal, d.dao?.vote]
    .filter(Boolean)
    .map((s) => s.reference?.txHash),
);
const courtStep = (h, i) =>
  i === 0
    ? "Court DAO launched"
    : h === d.dao?.seat?.createdAt.txHash
      ? "Court seat opened"
      : referenceTxs.has(h)
        ? "Court reference scripts published"
        : "Resolver and court stake credentials registered";
const list = [
  ["Moiety Settings launched", txs.settings],
  ["Reference scripts published", txs.referenceScripts],
  ...(txs.court ?? []).map((h, i) => [courtStep(h, i), h]),
];
out.push("| Deployment transaction | Hash |");
out.push("|---|---|");
for (const [what, h] of list) out.push(`| ${what} | ${tx(h)} |`);
console.log(out.join("\n"));
