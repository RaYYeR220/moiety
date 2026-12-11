# Moiety

**Prediction markets on Cardano governance, settled in the open.**

The Mesh SDK maintenance request (600,000 ₳ from the Cardano treasury) has 50.05% of the DRep stake it needs to pass; it needs 67%, and it expires at the end of epoch 675. Today the only way to hold a view on that vote is to talk about it. Moiety lets anyone hold one: lock 1 ₳, receive one YES half and one NO half, keep the half you believe in and sell the other. When the vote settles, the half that was right redeems for 1 ₳.

Moiety is the conditional-token prediction market the ContractsLibrary roadmap marks *Implement now* (candidate #7), built to the library's ready-to-audit bar and composed from its parts:

- **Complete sets.** 1 unit of collateral mints 1 YES + 1 NO; a complete set always burns back for 1 unit before settlement. After settlement the winning half pays 1 unit less a 2% fee, the losing half pays nothing, and if a market ends Invalid every share pays exactly half a unit. Solvency holds by construction and is property-tested against the real minting policy.
- **A book that needs no liquidity providers.** Orders are UTxOs anyone can fill, wholly or partly, at the maker's price or better. When a YES bid at 0.62 and a NO bid at 0.40 add up to more than 1 ₳, anyone can match them by minting a fresh pair and keep the 0.02 spread. The book and the shares policy never refer to each other: the match is two ordinary fills and a mint in one transaction.
- **Resolution with a court.** Anyone asserts an outcome by locking the market's bond. If nobody disputes it within the liveness window it stands. A dispute matches the bond and opens a court in the same transaction: a poll of a ContractsLibrary DAO whose three options are three ruling scripts. The protocol holds its own court seat (a DAO stake position owned by the resolver script), so anyone can dispute without holding DAO stake. The winning ruling leaves a permanent on-chain receipt that anyone applies; the side it agrees with takes both bonds, and a wrong unchallenged claim forfeits its bond to the treasury.

## How it uses cardano-init and ContractsLibrary

The repository's first commit is the project `cardano-init --name moiety --contracts-library --devnet yaci` generated; everything since builds on that layout (`on-chain/` Aiken, `off-chain/` MeshJS, `devnet/` Yaci DevKit, `spec/`, `blueprint/`), plus `frontend/` and `tx3/`.

| ContractsLibrary part | Where Moiety uses it | Why it is load-bearing |
|---|---|---|
| **Settings** (`settings_typed`) | Protocol parameters: pause, fee, creation fee, treasury, bond, liveness, court window, minimum claim window. Read as a reference input; its policy and token name are validator parameters. | Every market copies the fee, treasury, bond, liveness and court window at creation, so governance can shape future markets but never reach into a live one. Pausing stops new markets and new shares, never an exit. |
| **Pluggable authorization** (`authorization.is_authorized`) | A market's resolver and an order's owner are `Credential`s: a key, a multisig, a smart wallet, a DAO, or the Moiety resolver script via withdraw-0. | The optimistic resolver is just one resolver a market can name. The resolver's withdraw-0 inspects every action that relies on it, as the library's caution requires. |
| **DAO** (stake, proposal, vote validators; effect scripts; `am_i_the_winner`) | The court. Each dispute opens a poll whose results are the three court ruling scripts; the protocol's court seat is a DAO stake position owned by the resolver script. | Rulings are decided by stake-weighted votes under the DAO's own thresholds and timings. The winning ruling script mints a receipt named after the poll, so a ruling survives the poll being closed by anyone. |
| **Off-chain parts** (`@contracts-library/meshjs`) | Settings launch/propose/apply, DAO settings, stake positions, proposals, votes, tallies, closes. | Moiety's own builders follow the same `<action>Parts` shape and compose with the library's in single transactions. |

The library's composability rule (validators assert only about their own UTxOs, their authorization, the validity range and related UTxOs, never about total inputs, outputs or value) is followed throughout; `spec/` states where each rule is enforced.

## Architecture

```mermaid
flowchart LR
  S[Settings<br/>ContractsLibrary] -->|policy, name| M[market<br/>NFT + terms + outcome]
  M -->|market policy| SH[shares<br/>YES/NO policy + vaults]
  M -->|market policy| B[book<br/>resting orders]
  SH -->|shares policy| B
  D[DAO<br/>ContractsLibrary] -->|proposal policy| C[court ×3<br/>ruling receipts]
  D -->|stake policy| R
  M -->|market policy| R[resolver<br/>assertions + withdraw-0]
  C -->|court hashes| R
  R -. names .-> M
```

| Validator | Purposes | Parameters | Size |
|---|---|---|---|
| `market` | mint, spend | Settings policy and token name | 4.4 kB |
| `shares` | mint, spend | market policy, Settings policy and token name | 4.8 kB |
| `book` | spend | market policy, shares policy | 2.6 kB |
| `resolver` | mint, spend, withdraw, publish | market policy, DAO proposal policy, DAO stake policy, court hashes | 7.3 kB |
| `court` (×3) | mint, withdraw, spend, publish | DAO proposal policy, ruling | 1.5 kB |

Logic lives in `on-chain/lib/moiety/*.ak`; `on-chain/validators/*.ak` are thin wrappers, as in the library. The specification is in [`spec/`](spec/README.md): state machines, every transaction's shape, invariants, and the threat model with the test that covers each threat.

## Security

- **234 on-chain tests** (`aiken check`): 229 unit tests and 5 property tests (100 runs each). Negative tests are attacks written as transactions the validators must refuse: double satisfaction across orders, vaults and markets; the wrong end of the validity window; dust and franken addresses; datum hijacking; position fabrication; resolution/refund races; Settings tampering; the withdraw-0 caution (a second market riding on one authorization); stale fills; court poll reuse, late polls and ruling omission.
- **Two independent review rounds.** Every finding was fixed and kept as a regression test (`audit_*` in `on-chain/lib/moiety/*.test.ak`).
- **Exits never depend on Settings.** Burns, redemptions, refunds, fills, cancels, assertions, disputes and sweeps never read it.
- **Devnet end to end.** `just test` runs the full lifecycle on a Yaci devnet, including transactions the node must refuse.
- **Known limits** are listed in [`spec/README.md`](spec/README.md) and each contract's spec: for example, resolution depends on DAO voters turning out; makers must set an order's expiry (the app defaults it to the market's close) to avoid fills between the outcome becoming known and being recorded; each court receipt keeps about 1.5 ₳ locked forever.

## Run it

Requirements: `just`, Aiken 1.1.24, Node 22+, Yaci DevKit 0.12 (`npm i -g @bloxbean/yaci-devkit`; Linux or macOS, or WSL2 on Windows). Optional: the Tx3 toolchain (`trix`).

```bash
just build        # on-chain blueprint, off-chain library, Tx3 templates
just test         # aiken check, off-chain unit tests, devnet end-to-end suites
just frontend     # the app on http://localhost:3000, against preprod
```

`just frontend` reads `frontend/.env.local` (written from [`frontend/.env.example`](frontend/.env.example) on first run) and works out of the box with no credentials, through the public [Koios](https://koios.rest) API. A [Demeter](https://demeter.run) key for its Blockfrost-compatible API, or a Blockfrost project id, is optional and takes precedence. Any key stays on the app's server; the browser talks to `/api/chain`.

The command-line client drives every action against the devnet or preprod: `just -f off-chain/Justfile --list`.

## Preprod deployment

See [`deployments/preprod.json`](deployments/preprod.json) for the full record (script hashes, addresses, reference-script UTxOs, Settings and DAO instances, and the deployment transactions).

## Repository

```
on-chain/    Aiken validators, logic and tests
off-chain/   MeshJS library, client and CLI
devnet/      Yaci DevKit devnet and the end-to-end suites
tx3/         Tx3 templates for every Moiety transaction
frontend/    Next.js app
spec/        protocol specification
deployments/ deployment records
FEEDBACK.md  developer experience notes
```

## Team

Yehor ([@RaYYeR220](https://github.com/RaYYeR220)) — solo.

## License

Apache-2.0
