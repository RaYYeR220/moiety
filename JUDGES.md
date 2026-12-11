# Reviewing Moiety in ten minutes

## 1. See it running (2 minutes, no wallet needed)

Open **https://moiety-sigma.vercel.app**.

- **Markets** lists the preprod markets. Five ask about live Cardano governance actions (Mesh SDK Maintenance 2026, Cardano Global Events 2027, Mithril, Republic Integration, the 2027 Net Change Limit). Each question was read back from its creation transaction's metadata and checked against the hash the market commits to.
- Open a market: the order book, the supply (collateral = YES = NO, always), and the resolution timeline.
- **Try it**: Connect → Demo wallet (a throwaway key kept in your browser) → Get 25 test ₳. Then buy from the book, mint a complete set, or press **Match 3 sets** on the Mesh SDK, Global Events or Mithril market, where a YES bid and a NO bid cross: you mint the pairs and keep the spread. Every button signs and submits a real preprod transaction and links it on Cardanoscan.
- **Protocol** shows the deployed scripts and the live Settings values.

## 2. Check the chain (3 minutes)

The README's [Preprod deployment](README.md#preprod-deployment) section lists every script hash, address, policy id and reference script, with links. Transactions worth opening:

| What happens | Transaction |
|---|---|
| Two bids matched by minting a fresh pair (YES bid fill + NO bid fill + 6 sets minted, one transaction) | [d7a8ef24…](https://preprod.cardanoscan.io/transaction/d7a8ef24d1c04f554a95cb31469b8ac3314c48453ddb00addc0dfe242f6af094) |
| A market created with its question document in metadata label 674 | [68585b0b…](https://preprod.cardanoscan.io/transaction/68585b0b1b122d795f3ddce615818cff21063d4fc908fb99a10bca644df90d5b?tab=metadata) |
| A claim nobody disputes: assert, then finalize after the 15-minute liveness | [10401354…](https://preprod.cardanoscan.io/transaction/10401354d2b7b7a30d95b366d4cae8a930c779891c689733b42c6842cc1b7b13) → [8105436c…](https://preprod.cardanoscan.io/transaction/8105436c723267a34f0b1aa111dd36fa9088066142e14f3ec21e2508ba4b5850) |
| A wrong claim taken to the court: the dispute opens a DAO poll in the same transaction through the protocol's court seat | [8e79b26f…](https://preprod.cardanoscan.io/transaction/8e79b26fad855dcb455f423301233d5539d35101e6ece1c64c0e3005a5cd8d2a) |
| The poll closes and the winning court script mints a permanent receipt; anyone then applies the ruling from it | [5cdbd492…](https://preprod.cardanoscan.io/transaction/5cdbd4923db0597fd31f39df3d106a4216a8047141390045da33eecf607f37c0) → [3b8223eb…](https://preprod.cardanoscan.io/transaction/3b8223eb5cadc72daa3d4e92640dce18943b36f986046b93b519d1f146d87f97) |
| A visitor's demo wallet funded by the app, then buying 10 YES from a resting ask | [ef05ec35…](https://preprod.cardanoscan.io/transaction/ef05ec350f07ea30e52f5a8fbdf2e8d57eb37e3e498856695c718351bf797878) → [fdb9f8d3…](https://preprod.cardanoscan.io/transaction/fdb9f8d3d9a59b5dd3b33f46e287baa78ab3c2474340b7f8b0ffdcf2f4801281) |

## 3. Run it yourself (5 minutes plus test time)

```bash
git clone https://github.com/RaYYeR220/moiety && cd moiety
just build
just test        # 234 on-chain tests, off-chain unit tests, devnet end-to-end suites (Linux/macOS/WSL2)
just frontend    # the app against preprod on http://localhost:3000
```

`just frontend` works without any key through the public Koios API; a Demeter or Blockfrost key in `frontend/.env.local` is used instead when set.

## 4. Where to read

- [`spec/`](spec/README.md): state machines, invariants and the threat model of each validator.
- [`SECURITY.md`](SECURITY.md): two review rounds, every finding with the test that refuses it.
- [`CLAIMS.md`](CLAIMS.md): every claim with its evidence, and what is not claimed.
- [`FEEDBACK.md`](FEEDBACK.md): what we hit with cardano-init, ContractsLibrary, Yaci DevKit, Tx3, Demeter and Mesh.
- [`pitch/moiety-pitch.pdf`](pitch/moiety-pitch.pdf): the business case.
