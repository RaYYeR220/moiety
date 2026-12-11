# Moiety

**Prediction markets on Cardano governance, settled in the open.**

Live on preprod: **https://moiety-sigma.vercel.app** (no wallet or key needed). Reviewing? [JUDGES.md](JUDGES.md) is a ten-minute path through it.

The Mesh SDK maintenance request (600,000 ₳ from the Cardano treasury) had 50.45% of the voting DRep stake at noon UTC on 11 December; it needs 67%, and the vote is decided when epoch 675 starts on 20 December. Today the only way to hold a view on that vote is to talk about it. Moiety lets anyone hold one: lock 1 ₳, receive one YES half and one NO half, keep the half you believe in and sell the other. When the vote settles, the half that was right redeems for 1 ₳.

Moiety is the conditional-token prediction market the ContractsLibrary roadmap marks *Implement now* (candidate #7), built to the library's ready-to-audit bar and composed from its parts:

- **Complete sets.** 1 unit of collateral mints 1 YES + 1 NO; a complete set always burns back for 1 unit before settlement. After settlement the winning half pays 1 unit less a 2% fee, the losing half pays nothing, and if a market ends Invalid every share pays exactly half a unit. Solvency holds by construction and is property-tested against the real minting policy.
- **A book that needs no liquidity providers.** Orders are UTxOs anyone can fill, wholly or partly, at the maker's price or better. When a YES bid at 0.62 and a NO bid at 0.40 add up to more than 1 ₳, anyone can match them by minting a fresh pair and keep the 0.02 spread. The book and the shares policy never refer to each other: the match is two ordinary fills and a mint in one transaction.
- **Resolution with a court.** Anyone asserts an outcome by locking the market's bond. If nobody disputes it within the liveness window it stands. A dispute matches the bond and opens a court in the same transaction: a poll of a ContractsLibrary DAO whose three options are three ruling scripts. The protocol holds its own court seat (a DAO stake position owned by the resolver script), so anyone can dispute without holding DAO stake. The winning ruling leaves a permanent on-chain receipt that anyone applies; the side it agrees with gets its bond back plus half of the other side's, the treasury the other half.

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

The command-line client drives every action against the devnet or preprod: `just -f off-chain/Justfile --list`. It includes a keeper anyone can run, `just -f off-chain/Justfile keeper --watch 60`, which matches every crossing YES/NO bid pair by minting fresh pairs and keeps the spread (`--dry` lists the pairs without submitting).

## Preprod deployment

**Live app: https://moiety-sigma.vercel.app** (preprod; no browser wallet needed: it offers a throwaway demo wallet and a faucet).

Settings on preprod: a 2% fee on winning payouts, 5 ₳ to create a market, a 10 ₳ bond, 15 minutes of liveness and a 90-minute court window. The court DAO's polls run 10 minutes of draft, 30 of voting and 10 of tally, short enough to watch a dispute from start to finish. The treasury is the deployer's address.

Network: **preprod**. Plutus v3, Aiken v1.1.24+bacbeb3.

| Validator | Holds / mints | Script hash (= policy id where it mints) | Address | Reference script |
|---|---|---|---|---|
| market | market NFTs (policy) and markets (address) | [`2f30a5f43188c6e1bce13f8493317b3ebbd12c5234510b8d0d7fbe8f`](https://preprod.cardanoscan.io/tokenPolicy/2f30a5f43188c6e1bce13f8493317b3ebbd12c5234510b8d0d7fbe8f) | [addr_test1wqhnpf…lwhhk9](https://preprod.cardanoscan.io/address/addr_test1wqhnpf05xxyvdcduuylcfye30vlth5fv2g69zzudp4lmarclwhhk9) | [b2a9ab20b4…e60415#0](https://preprod.cardanoscan.io/transaction/b2a9ab20b4a0d95c59ad08cbc3e279762c45ee17f596c96f2f0a45ae19e60415?tab=utxo) |
| shares | YES/NO shares (policy) and collateral vaults (address) | [`d558d92d53eff1938df66628e82d377d866c70b8b4e32bbe4bdc821e`](https://preprod.cardanoscan.io/tokenPolicy/d558d92d53eff1938df66628e82d377d866c70b8b4e32bbe4bdc821e) | [addr_test1wr243k…6as4pa](https://preprod.cardanoscan.io/address/addr_test1wr243kfd20hlryud7enz36pdxa7cvmrshz6wx2a7f0wgy8s6as4pa) | [b2a9ab20b4…e60415#1](https://preprod.cardanoscan.io/transaction/b2a9ab20b4a0d95c59ad08cbc3e279762c45ee17f596c96f2f0a45ae19e60415?tab=utxo) |
| book | resting orders | `bbc66f65b485e3634ec6cabbc6a786b95777d51fe1c7e006c6d7c926` | [addr_test1wzauvm…js5rss](https://preprod.cardanoscan.io/address/addr_test1wzauvmm9kjz7xc6wcm9th348s6u4wa74rlsu0cqxcmtujfsjs5rss) | [b2a9ab20b4…e60415#2](https://preprod.cardanoscan.io/transaction/b2a9ab20b4a0d95c59ad08cbc3e279762c45ee17f596c96f2f0a45ae19e60415?tab=utxo) |
| resolver | assertion NFTs (policy), assertions and the court seat (address), withdraw-0 | [`340cdf709eaee6543c012297384b791faaf8143e2a38ab3bfe4dc3b5`](https://preprod.cardanoscan.io/tokenPolicy/340cdf709eaee6543c012297384b791faaf8143e2a38ab3bfe4dc3b5) | [addr_test1wq6qeh…dnqv72](https://preprod.cardanoscan.io/address/addr_test1wq6qehmsn6hwv4puqy3fwwzt0y0647q58c4r32emlexu8dgdnqv72) | [414799b082…d5e0d8#0](https://preprod.cardanoscan.io/transaction/414799b082f5b9168e4f9c4fd6572c44ee672c2c3482b9ab566f75ea17d5e0d8?tab=utxo) |
| court: yes wins | ruling receipts (policy), DAO effect | [`bfbc75f93d4ff48bbe2ddec58131e518b67875ba6d3aaabedc6ad9b5`](https://preprod.cardanoscan.io/tokenPolicy/bfbc75f93d4ff48bbe2ddec58131e518b67875ba6d3aaabedc6ad9b5) | [addr_test1wzlmca…gm0av3](https://preprod.cardanoscan.io/address/addr_test1wzlmca0e848lfza79h0vtqf3u5vtv7r4hfkn4247m34dndggm0av3) | [414799b082…d5e0d8#1](https://preprod.cardanoscan.io/transaction/414799b082f5b9168e4f9c4fd6572c44ee672c2c3482b9ab566f75ea17d5e0d8?tab=utxo) |
| court: no wins | ruling receipts (policy), DAO effect | [`3f64ada67f004994d2f48a60ab93e7854dbdce0e2ed8abf37be6d851`](https://preprod.cardanoscan.io/tokenPolicy/3f64ada67f004994d2f48a60ab93e7854dbdce0e2ed8abf37be6d851) | [addr_test1wqlkft…lmax45](https://preprod.cardanoscan.io/address/addr_test1wqlkftdx0uqyn9xj7j9xp2unu7z5m0wwpchd32ln00nds5glmax45) | [414799b082…d5e0d8#2](https://preprod.cardanoscan.io/transaction/414799b082f5b9168e4f9c4fd6572c44ee672c2c3482b9ab566f75ea17d5e0d8?tab=utxo) |
| court: invalid | ruling receipts (policy), DAO effect | [`6da4d1c4ced04235b17424288ebc3fa6da1b0be910b8d818c94f94b7`](https://preprod.cardanoscan.io/tokenPolicy/6da4d1c4ced04235b17424288ebc3fa6da1b0be910b8d818c94f94b7) | [addr_test1wpk6f5…z9y2cs](https://preprod.cardanoscan.io/address/addr_test1wpk6f5wyemgyydd3wsjz3r4u87nd5xctaygt3kqce98efdcz9y2cs) | [7db6990ce0…fccc6a#0](https://preprod.cardanoscan.io/transaction/7db6990ce07c8784714d5e1c38da47d2d3a6755faf7e311b1a9151fd58fccc6a?tab=utxo) |
| DAO stake (ContractsLibrary) | stake positions | [`5fca582d75f34246484b6e86a3beaffc7648b02c2e581e8967743f95`](https://preprod.cardanoscan.io/tokenPolicy/5fca582d75f34246484b6e86a3beaffc7648b02c2e581e8967743f95) | [addr_test1wp0u5k…ay3z7t](https://preprod.cardanoscan.io/address/addr_test1wp0u5kpdwhe5y3jgfdhgdga74l78vj9s9sh9s85fva6rl9gay3z7t) | [7db6990ce0…fccc6a#1](https://preprod.cardanoscan.io/transaction/7db6990ce07c8784714d5e1c38da47d2d3a6755faf7e311b1a9151fd58fccc6a?tab=utxo) |
| DAO proposal (ContractsLibrary) | court polls | [`3283397c7aea7202d56d8a37c7964c33b9048e10772c3b691435cd8e`](https://preprod.cardanoscan.io/tokenPolicy/3283397c7aea7202d56d8a37c7964c33b9048e10772c3b691435cd8e) | [addr_test1wqegxw…dq8xl0](https://preprod.cardanoscan.io/address/addr_test1wqegxwtu0t48yqk4dk9r03ukfsemjpywzpmjcwmfzs6umrsdq8xl0) | [842abb92e0…468cfd#0](https://preprod.cardanoscan.io/transaction/842abb92e0e250a2d323cf902e3f618b7a3c1e59b1192aa2cf578f218b468cfd?tab=utxo) |
| DAO vote (ContractsLibrary) | votes | `3e2569bb4c1998708966b9c735361c9f381a851457c5c732d2ad2c15` | [addr_test1wqlz26…q470tz](https://preprod.cardanoscan.io/address/addr_test1wqlz26dmfsvesuyfv6uuwdfkrj0nsx59z3tut3ej62kjc9gq470tz) | [842abb92e0…468cfd#1](https://preprod.cardanoscan.io/transaction/842abb92e0e250a2d323cf902e3f618b7a3c1e59b1192aa2cf578f218b468cfd?tab=utxo) |

| Instance | Policy id | Token name | Address |
|---|---|---|---|
| Moiety Settings (ContractsLibrary `settings_typed`) | [`3da11ae239b552f2e3671ecbc3eb29663b3954ce19d9edacb9322ece`](https://preprod.cardanoscan.io/tokenPolicy/3da11ae239b552f2e3671ecbc3eb29663b3954ce19d9edacb9322ece) | `73657474696e6773` | [addr_test1wq76zx…cas66y](https://preprod.cardanoscan.io/address/addr_test1wq76zxhz8x649uhrvu0vhslt99nrkw25ecvanmdvhyezanscas66y) |
| Court DAO Settings (ContractsLibrary) | [`2644d7578da4392f3e44e98ebb1ac7dcbac9cb934a5efa2ead250ab5`](https://preprod.cardanoscan.io/tokenPolicy/2644d7578da4392f3e44e98ebb1ac7dcbac9cb934a5efa2ead250ab5) | `73657474696e6773` | [addr_test1wqnyf4…vglnj6](https://preprod.cardanoscan.io/address/addr_test1wqnyf46h3kjrjte7gn5cawc6clwt4jwtjd99a73w45js4dgvglnj6) |
| Demo court token (test networks only) | [`9caad7d5d64621269e071d92d2a2cc4803cceac3fd6dd80c62571920`](https://preprod.cardanoscan.io/tokenPolicy/9caad7d5d64621269e071d92d2a2cc4803cceac3fd6dd80c62571920) | `4d6f69657479436f757274` | — |
| Court seat (stake position owned by the resolver) | [`5fca582d75f34246484b6e86a3beaffc7648b02c2e581e8967743f95`](https://preprod.cardanoscan.io/tokenPolicy/5fca582d75f34246484b6e86a3beaffc7648b02c2e581e8967743f95) | `512d8edfbff6fd8c…cebdf4` | [addr_test1wp0u5k…ay3z7t](https://preprod.cardanoscan.io/address/addr_test1wp0u5kpdwhe5y3jgfdhgdga74l78vj9s9sh9s85fva6rl9gay3z7t) |
| Reference-script holder (no spending path) | — | — | [addr_test1wpfdc0…ez7f2d](https://preprod.cardanoscan.io/address/addr_test1wpfdc02rkmfyvh5kzzwwwk4kr2l9a8qa3g7feehl3ga022qez7f2d) |

| Deployment transaction | Hash |
|---|---|
| Moiety Settings launched | [812f7385cc…5fa3aa](https://preprod.cardanoscan.io/transaction/812f7385cc6f232534524c439c287834ccdea2e8f501b8ce35825626065fa3aa) |
| Reference scripts published | [b2a9ab20b4…e60415](https://preprod.cardanoscan.io/transaction/b2a9ab20b4a0d95c59ad08cbc3e279762c45ee17f596c96f2f0a45ae19e60415) |
| Court DAO launched | [e830ec22ba…5d6894](https://preprod.cardanoscan.io/transaction/e830ec22ba2864011b76c7946e827fbbd37196450fed13304cef4d2e025d6894) |
| Court reference scripts published | [414799b082…d5e0d8](https://preprod.cardanoscan.io/transaction/414799b082f5b9168e4f9c4fd6572c44ee672c2c3482b9ab566f75ea17d5e0d8) |
| Court reference scripts published | [7db6990ce0…fccc6a](https://preprod.cardanoscan.io/transaction/7db6990ce07c8784714d5e1c38da47d2d3a6755faf7e311b1a9151fd58fccc6a) |
| Court reference scripts published | [842abb92e0…468cfd](https://preprod.cardanoscan.io/transaction/842abb92e0e250a2d323cf902e3f618b7a3c1e59b1192aa2cf578f218b468cfd) |
| Resolver and court stake credentials registered | [79ad4f08b7…2f6d20](https://preprod.cardanoscan.io/transaction/79ad4f08b7f8555d17d2ea8e676ea33fbb6a8da47cd9a2ecd16a35845a2f6d20) |
| Court seat opened | [9cd8f6517a…317464](https://preprod.cardanoscan.io/transaction/9cd8f6517ae1ddf838b465f784ac1096e02583793989038a00b6328156317464) |

The tables are printed from [`deployments/preprod.json`](deployments/preprod.json) by `just -f off-chain/Justfile deployment-table`.

### Markets

Each question document sits in its market's creation transaction (CIP-20 metadata, label 674); the source documents are in [`deployments/questions/`](deployments/questions/). The first five ask about live Cardano governance actions; the last two were short markets for walking the resolution paths.

| Market id | Question | Trading closes (UTC) | Created |
|---|---|---|---|
| `477eee258a…` | Will DReps ratify Mesh SDK Maintenance 2026 (600,000 ₳ from the treasury) before it expires? | 20 Dec 2026, 21:00 | [68585b0b1b…](https://preprod.cardanoscan.io/transaction/68585b0b1b122d795f3ddce615818cff21063d4fc908fb99a10bca644df90d5b) |
| `32eaf10664…` | Will DReps ratify Cardano Global Events 2027 (24,995,775 ₳ from the treasury) before it expires? | 20 Dec 2026, 21:00 | [7979b81191…](https://preprod.cardanoscan.io/transaction/7979b81191edc72d8dab34ac8baa0c2500b1ac50c42cd7f852b692f5fa8764b8) |
| `01ebe00b98…` | Will DReps ratify 2,317,500 ₳ for Mithril's continuous development and maintenance before it expires? | 30 Dec 2026, 21:00 | [4254c017b7…](https://preprod.cardanoscan.io/transaction/4254c017b7c45f170b571cb5903d16715a38698b6b50b8ec25aee37fd3c67907) |
| `4b0b7fe089…` | Will DReps ratify Republic Integration (3,120,000 ₳ from the treasury) before it expires? | 30 Dec 2026, 21:00 | [a8bf6bdc33…](https://preprod.cardanoscan.io/transaction/a8bf6bdc33db0e8a8f4f3c39687c4355169ffade69615b72e3e2e88f50dd2583) |
| `8e4361c44d…` | Will more DRep stake vote yes than no on the 2027 Net Change Limit info action before its voting ends? | 9 Jan 2027, 21:00 | [e45886214b…](https://preprod.cardanoscan.io/transaction/e45886214b52e4ff0beb26306ffef016801ff6e195f959d2e3ead3c2715385df) |
| `0faffe5e15…` | Will Koios report DRep support of at least 50% for Mesh SDK Maintenance 2026 at 12:00 UTC on 11 December 2026? | 11 Dec 2026, 12:00 | [85aa0e9f2f…](https://preprod.cardanoscan.io/transaction/85aa0e9f2f20a10af71454e3d5f97392f2cc0d23839fc1200e059910dfaa76de) |
| `2a01b61d84…` | Will Koios report DRep support of at least 67% for Mesh SDK Maintenance 2026 at 12:00 UTC on 11 December 2026? | 11 Dec 2026, 12:00 | [c6407ba4bd…](https://preprod.cardanoscan.io/transaction/c6407ba4bdfc567318ffad22b33105122493fc7035fa07612bd5f3099b619cba) |

### What happened on preprod

| Step | Transaction |
|---|---|
| A YES bid and a NO bid matched by minting 6 fresh pairs: two bid fills and a mint in one transaction | [d7a8ef24d1…](https://preprod.cardanoscan.io/transaction/d7a8ef24d1c04f554a95cb31469b8ac3314c48453ddb00addc0dfe242f6af094) |
| A visitor's demo wallet funded by the app's faucet | [ef05ec350f…](https://preprod.cardanoscan.io/transaction/ef05ec350f07ea30e52f5a8fbdf2e8d57eb37e3e498856695c718351bf797878) |
| The same visitor buys 10 YES from a resting ask, from the app | [fdb9f8d3d9…](https://preprod.cardanoscan.io/transaction/fdb9f8d3d9a59b5dd3b33f46e287baa78ab3c2474340b7f8b0ffdcf2f4801281) |
| 67% market: an honest claim (NO) with its 10 ₳ bond | [10401354d2…](https://preprod.cardanoscan.io/transaction/10401354d2b7b7a30d95b366d4cae8a930c779891c689733b42c6842cc1b7b13) |
| 50% market: a wrong claim (NO; Koios read 50.45%, [snapshot](deployments/evidence/koios-mesh-sdk-2026-12-11T1200Z.json)) | [cb6a552d74…](https://preprod.cardanoscan.io/transaction/cb6a552d74bde591b44abec33ae3ba4a890fb9cc83f0eeaa421b435d876011ec) |
| Disputed through the court seat: the court poll is opened in the same transaction | [8e79b26fad…](https://preprod.cardanoscan.io/transaction/8e79b26fad855dcb455f423301233d5539d35101e6ece1c64c0e3005a5cd8d2a) |
| The poll accepted for voting | [85867c92eb…](https://preprod.cardanoscan.io/transaction/85867c92eb85c9581a17e827eea954785a4290c36e233123c0cd11c187d1e22d) |
| Court tokens staked and a YES vote cast | [1f153b47f6…](https://preprod.cardanoscan.io/transaction/1f153b47f688384a0fd0e7050c8318f78bab488870980e0a256e0107622de82d) |
| Voting ended | [df8f6b76ab…](https://preprod.cardanoscan.io/transaction/df8f6b76ab3763fb9faacaf43f26e62462478c6e224d67502caf6fe9139be977) |
| Votes tallied | [23a9013192…](https://preprod.cardanoscan.io/transaction/23a9013192cca8a2a05f9ef14165310f6899d66b1d6ff79ab7e02475cbc67259) |
| Poll closed: the winning court script mints its ruling receipt | [5cdbd4923d…](https://preprod.cardanoscan.io/transaction/5cdbd4923db0597fd31f39df3d106a4216a8047141390045da33eecf607f37c0) |
| Ruling applied from the receipt: the 50% market resolves YES; the disputer gets its bond back plus half of the claimant's, the treasury the other half | [3b8223eb5c…](https://preprod.cardanoscan.io/transaction/3b8223eb5cadc72daa3d4e92640dce18943b36f986046b93b519d1f146d87f97) |
| 10 winning YES redeemed for 19.6 ₳ (2 ₳ each, less the 2% fee) | [a2e92f3f2c…](https://preprod.cardanoscan.io/transaction/a2e92f3f2c7298330b415d5e273b5631049f836c98fe69f033e1a372d970da90) |
| 67% market: nobody disputed, so the claim is finalized after its liveness | [8105436c72…](https://preprod.cardanoscan.io/transaction/8105436c723267a34f0b1aa111dd36fa9088066142e14f3ec21e2508ba4b5850) |
| 10 winning NO redeemed for 19.6 ₳ | [2460aa3038…](https://preprod.cardanoscan.io/transaction/2460aa3038cd0fc776ac7c0f6d9bdaa5d5f0e9681042796ca38858c3c48e3da1) |
| A maker takes back an order left on a settled market | [0011a77023…](https://preprod.cardanoscan.io/transaction/0011a770230f86efce17b7384d1e3e4d50cbe6366157cb4014d875efb619f3e5) |

Three YES bids cross a resting NO bid on the Mesh SDK, Cardano Global Events and Mithril markets ([bcb31f5b74…](https://preprod.cardanoscan.io/transaction/bcb31f5b74b7afc7e7eca3d7f27abc3842808f8ebaa99dfbeca5528d509f7911), [4c2d0fd01f…](https://preprod.cardanoscan.io/transaction/4c2d0fd01fe4f60404da62d9d6ca99f8f2c0834ced1c5c7118f0625653c1e8eb), [a9599a478f…](https://preprod.cardanoscan.io/transaction/a9599a478f1b3fa4b8a62b854827cc4330ceb1a8b18ded0a55e6ebfdda8a351f)): anyone can press Match on those market pages, mint 3 pairs and keep the 0.06 ₳ spread.

## Repository

```
on-chain/    Aiken validators, logic and tests
off-chain/   MeshJS library, client and CLI
devnet/      Yaci DevKit devnet and the end-to-end suites
tx3/         Tx3 templates for every Moiety transaction
frontend/    Next.js app
spec/        protocol specification
deployments/ deployment records
pitch/       the business case (moiety-pitch.pdf)
JUDGES.md    a ten-minute review path
CLAIMS.md    every claim with its evidence, and what is not claimed
SECURITY.md  review rounds and the test behind each finding
FEEDBACK.md  developer experience notes
```

## Team

Yehor ([@RaYYeR220](https://github.com/RaYYeR220)) — solo.

## License

Apache-2.0
