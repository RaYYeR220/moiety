# Developer experience notes

Friction we hit while building Moiety with `cardano-init` (v0.6.1), ContractsLibrary (v0.2.0, `contracts-library-aiken` v0.1.0), Yaci DevKit (0.12) and Tx3 (trix 0.28). Each note says what happened, how we worked around it, and what would have saved the time. Most are small; together they cost a few hours.

## cardano-init

1. **No first commit without a git identity, and no clear error.** On a fresh WSL Ubuntu with no `user.name`/`user.email`, `cardano-init --contracts-library` scaffolded the project but the initial commit silently failed; the only hint was a later `fatal: your current branch 'master' does not have any commits yet`. For this hackathon the first commit *is* the rule, so this matters. Suggestion: check the identity before scaffolding and stop with a one-line fix (`git config --global user.email …`), or print a red banner when the commit fails.
2. **On Windows the devnet tests pass by skipping.** Yaci DevKit's npm launcher supports only Linux x64 and macOS arm64, so on native Windows `devnet-test.sh` skips the devnet e2e and `just test` still prints "All tests passed" unless `CARDANO_INIT_REQUIRE_DEVNET=1` is set. A newcomer can believe their protocol is tested end to end when it never touched a chain. Suggestion: make the skip loud (a warning that survives the summary) or fail by default, and point Windows users to WSL2 in the generated README.
3. **`cardano-init doctor` reports the system Node.** With Node 22 installed through nvm, `doctor` (and the scaffold's dependency check) still saw `/usr/bin/node` 18 in a non-interactive shell and reported Node as missing. Suggestion: name the binary it found (`node 18.19.1 at /usr/bin/node`) so the PATH problem is obvious.
4. **Slow template integration test.** The generated gift-card devnet test took about 6 minutes for one scenario, mostly waiting out Settings timing. Suggestion: a near-zero apply delay on the devnet in the template.
5. **Name clash between a validator and its logic module.** The natural layout (`lib/<project>/book.ak` with the logic, `validators/book.ak` with `validator book`) fails with `duplicate::name` because the imported module name and the validator share a scope. We aliased the imports (`use moiety/book.{validate_order} as book_logic`). Suggestion: show this layout, with the alias, in the template, since the template itself recommends thin validators over library logic.

## ContractsLibrary

6. **Documentation drift around publishing.** The npm dist-tags `latest`, `next` and `beta` all point to 0.2.0, while the docs say previews go to `next`; the website install page and `llms.txt` still say the library is "not published to any package registry"; the MeshJS e2e README still uses the pre-0.2.0 `buildLockTx` / `customSlotConfig` names; the Settings usage doc shows the old `get_settings_datum` signature (issue #137).
7. **`settings_typed` min-UTxO.** The default 1.5 ADA locked at launch is too little once a proposal is pending and the datum grows; the next propose fails on min-UTxO. We now lock enough for the largest datum at launch. Suggestion: size the launch output for `next` + `next_apply` being set.
8. **DAO effects can be closed without being applied.** `EndProposal` is permissionless, and `am_i_the_winner` (correctly) only proves that some poll named the script. An effect whose consequence must be applied by another contract can therefore be "sniped": anyone closes the poll first and the consequence never happens. We solved it with a receipt: the winning effect mints a permanent token named after the poll at its own address, and our resolver reads that receipt later. A small "receipt effect" building block in the library would make DAO rulings composable by any protocol.
9. **Datum growth meets "ada may only grow".** Several library-style continuations require that ada never decreases, while datums grow over a UTxO's life (a resolved outcome, a recorded `previous` reference). Off-chain code has to lock enough ada up front for the largest future datum. A helper that computes min-UTxO for a datum's worst case would help.

## Yaci DevKit

10. **The indexer stalls at the first epoch boundary.** With the default 10-minute epochs, Yaci Store (bundled with DevKit 0.12.0) stopped indexing at the first live epoch boundary, and every read afterwards saw a frozen chain. Passing `--epoch-length 3600` to the devnet avoided it for our test runs.

## Tx3

11. **Telemetry is on by default.** `trix` collects anonymous usage data unless `trix telemetry off` is run first; we turned it off. An opt-in prompt on first run would be friendlier.
12. **Templates with scripts are hard to test without a harness.** `trix check` and `trix build` validate our templates, but `trix test` scenarios cannot express the UTxO references and parameter-applied scripts a real protocol needs, so end-to-end coverage of script transactions needs a TypeScript harness like the library's own. A way to bind test inputs from earlier transactions in `trix test` would close the gap.

## Reaching preprod

13. **Two kinds of Demeter key look alike.** A project API key (`dmtr_apikey1…`) and a Blockfrost port key are both called "API key" in the console, but only the port key opens `https://{key}.cardano-preprod.blockfrost-m1.demeter.run`. With a project key every network and every service answers 401, with no hint about which key it expected. The cardano-init `.env` comments and the Developer Portal could name the port key explicitly.
14. **Mesh's `KoiosProvider` URL constructor always sends `Authorization: Bearer undefined`** when no token is given, which the public Koios tier refuses with 403. Constructing it by network name (`new KoiosProvider("preprod")`) leaves the header out. Nothing in the error points at the header.
15. **Mesh's Koios reads turn failures into empty results.** `fetchAddressUTxOs` returns `[]` on any HTTP error, so a throttled moment (Koios rate-limits bursts) reads as "this address holds nothing", and a deployment step can conclude that a script output does not exist. We added retries with backoff below Mesh.
16. **Koios answers from instances at different tips.** A transaction seen on one request can be missing on the next, so building right after a confirmation sometimes spends inputs that are already gone, and the node refuses it. We now wait for several sightings in a row before building the next transaction. Mesh's confirmation helpers could do the same for Koios.
17. **A Koios instance can lose its node.** One `submittx` answered HTTP 400 with `TxCmdTxSubmitConnectionError`: the transaction never reached a node. Mesh treats every 400 as a ledger refusal; retrying that case is safe.

## What worked well

- `cardano-init --contracts-library` produced a project that built and passed its tests on the first try in WSL.
- The Settings pattern (policy and token name as validator parameters, read as a reference input) composed into our market, shares and pause logic without friction.
- `authorization.is_authorized` let every role in Moiety (market resolvers, order owners) be a key or a script with one line, and its doc comment's caution shaped our resolver's design.
- The Developer Portal's "Detecting vulnerabilities" lecture gave us the attack list our tests are organised around.
