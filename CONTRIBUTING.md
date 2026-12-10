# Contributing

Moiety keeps the component layout `cardano-init` generated. The components compose through a fixed interface, not through imports across directories:

1. **The blueprint is the on-chain → off-chain contract.** `on-chain/`'s `build` writes the CIP-57 blueprint (`on-chain/plutus.json`, copied to `blueprint/plutus.json`). Every other component reads that file; none reaches into the Aiken sources for script bytes or parameter shapes.
2. **`.env` is the connection seam.** Whichever component provisions a local endpoint writes the standard variables (`INDEXER_URL`, …) into the root `.env` during its `dev`; consumers read them and fall back to a public provider when they are blank.
3. **Every component builds, tests and cleans on its own.** Each `Justfile` exposes `build`, `test` and `clean`; long-running modes (`dev`) are per component and never aggregated at the top level.
4. **The specification comes first.** `spec/` states what each validator enforces. Change the spec and the code in the same commit; if they disagree, one of them is wrong.
5. **Every rule has an attack test.** A new check in a validator comes with a test that builds the transaction it refuses, next to a passing control that differs in one field.

## Commands

```bash
just build        # all components
just test         # all tests, including the devnet end-to-end suites
just frontend     # the app against preprod
just clean
```

Run a single component with `just -f <dir>/Justfile <recipe>`; list its recipes with `just -f <dir>/Justfile --list`.

## Versions

Aiken 1.1.24 (Plutus V3), `aiken-lang/stdlib` v4.0.0, `input-output-hk/contracts-library-aiken` v0.1.0 (same compiled scripts as v0.2.0) with `@contracts-library/meshjs` 0.2.0, `@meshsdk/core` 2.0.1, Node 22+, Yaci DevKit 0.12. Bump the Aiken library and the npm package together.
