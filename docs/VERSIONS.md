# Toolchain and dependency versions

Pinned versions the on-chain program, the SDK and the devnet scripts were built and tested with (checked 12 Oct 2026).
Versions marked "exact" are pinned with `=` or an exact number; the rest follow the caret ranges in the manifests and the committed lockfiles.

## On-chain program and Rust tests

| Component | Version | Notes |
|---|---|---|
| Anchor (`anchor-lang`, `anchor-cli`) | 1.2.1 (exact) | `init-if-needed` feature enabled; `anchor-spl` is not used, SPL Token CPIs are raw `invoke_signed` calls (smaller binary, fewer moving parts) |
| `pyth-solana-receiver-sdk` | 2.0.0 (exact) | `PriceUpdateV2`, receiver program `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` |
| Solana CLI / Agave | 4.3.0 | `cargo-build-sbf` 4.4.0 with platform-tools v1.57 (rustc 1.95.0 inside) |
| Program binary | SBPF v3, about 266 KB | `opt-level = "z"`, fat LTO, `panic = "abort"`, cdylib only (no rlib) |
| Host Rust | 1.95.0 (stock) | builds the program and runs the program unit tests: `cargo test -p groundgraph --lib` |
| Host Rust for LiteSVM tests | 1.99.0 (extra toolchain) | `litesvm` 0.18.0 requires rustc 1.97.1 or newer: `cargo +1.99.0 test -p groundgraph-tests` |
| `litesvm` (Rust) | 0.18.0 (exact) | loads the SBPF v3 build without changes |
| `proptest` | 1.12.0 (exact) | |
| Workspace MSRV | 1.89.0 | `rust-version` in the root `Cargo.toml` |

Build and test commands (use `CARGO_BUILD_JOBS=2` on small machines):

```
cargo build-sbf --manifest-path programs/groundgraph/Cargo.toml --sbf-out-dir target/deploy
cargo test -p groundgraph --lib                    # math unit + property tests, writes the parity vectors
cargo +1.99.0 test -p groundgraph-tests            # LiteSVM integration suite (also `anchor test`)
cargo +1.99.0 test -p groundgraph-tests --test cu -- --nocapture   # compute unit table
FUZZ_CASES=2000 FUZZ_STATS=1 cargo +1.99.0 test -p groundgraph-tests --test adversarial -- --nocapture
                                                   # long adversarial fuzz run (CI runs 24 cases), prints one line per attack
```

### Fuzzing (Trident substitute)

Trident 0.12.0, the Anchor fuzzer, depends on `solana-sdk` ^2.3 and `trident-svm` ^0.2 and does not build against Anchor
1.2.1 on the Solana 3 crates this program uses. `tests/tests/adversarial.rs` covers the same ground with proptest on top of
LiteSVM, against the real binary: random sequences of honest buys, clock jumps (with a Pyth price posted at settle time) and
attacker transactions (buy, sell, merge, redeem, add_liquidity, remove_liquidity, settle, void) on two markets. An attack either names a
victim as the user without the victim's signature, or swaps one account of an otherwise valid instruction for another
known account (another market's vault, mint or LP mint, the other price feed, a victim's token account, the config, a
program, a random key). After every attack the oracle checks that no victim balance moved, that an instruction missing the
victim's signature failed, that every market is still solvent (`vault == N + fee_pool` and outcome supplies equal to
`N` minus the reserves while open), and after a deposit that the claim per LP token did not fall in any outcome. `the_oracle_catches_funds_moved_without_the_owner` proves the oracle fires: it lets the
victim cosign and expects the check to panic.

Run on 29 Nov 2026 with 2000 cases (verifiable build `6701f5d5...`): 26 080 attacker transactions, all 5 798
transactions without the victim's signature rejected, 102 account swaps accepted and none of them moved a token
balance; no invariant failed.

Run on 1 Dec 2026 with 2000 cases on the build with `add_liquidity` (296 656 bytes): 26 969 attacker transactions (3 508 of
them deposits, 215 accepted unaltered), all 5 877 transactions without the victim's signature rejected, 141 account swaps
accepted and none of them moved a token balance or lowered the value of an LP token; no invariant failed. A build that
minted 2% more LP tokens than the quote fails the run.

### Verifiable build

`solana-verify build --library-name groundgraph` (solana-verify 0.5.2, needs Docker) compiles the program inside the
official image pinned by digest for Agave 4.3.0, which `[workspace.metadata.cli]` in the root `Cargo.toml` selects. The
`verifiable-build` workflow runs it on every change to the program and writes both hashes to its run summary: the build of
that commit and the program on devnet.

Status on 30 Nov 2026: the devnet program (`5W8BS9j9ZFH7Uscjq2Sh7tU5SVmvf7Ay3fJMDjTnRPCC`, deployed 12 Oct 2026 at slot
510333684) has the sha256 recorded in `programs/groundgraph/deployments/devnet.json` (`afd8f685...` over the
266216 byte binary, checked against the on-chain ProgramData); `solana-verify get-program-hash`, which hashes the
binary without its trailing zero bytes, reports `908713e085662ade1f50cd02f33ffd1e30e618caed7cae713c5669f825978090`
for it. It was built with a plain `cargo build-sbf`, not in the
pinned image, so it cannot be reproduced from the repository yet. The next upgrade closes that gap:

```
VERIFIABLE=1 scripts/deploy-devnet.sh          # builds with solana-verify from a clean, committed tree, then upgrades
solana-verify verify-from-repo -u devnet --program-id 5W8BS9j9ZFH7Uscjq2Sh7tU5SVmvf7Ay3fJMDjTnRPCC \
  --library-name groundgraph --commit-hash <deployed commit> https://github.com/Fashich/Groundgraph
                                               # rebuilds from GitHub, compares, and (signed by the upgrade authority,
                                               # .keys/deployer.json) writes the verification PDA
solana-verify remote submit-job --program-id 5W8BS9j9ZFH7Uscjq2Sh7tU5SVmvf7Ay3fJMDjTnRPCC --uploader <upgrade authority>
                                               # OtterSec rebuilds it too; explorers then show the program as verified
```

`devnet.json` records how each deployment was built (`build`: `cargo build-sbf` or `solana-verify build @ <commit>`).

With `add_liquidity` the binary is 296 656 bytes (the local `cargo build-sbf` of Agave 4.3.0, which reproduced the
verifiable build `6701f5d5...` byte for byte before this change; the `verifiable-build` workflow reports the exact figure),
more than the 280 000 bytes reserved for ProgramData at the first deploy (`MAX_LEN` in `scripts/deploy-devnet.sh`, which
stops on a bigger binary). Before that upgrade, grow the account by at least 16 656 bytes; 40 000 leaves room for the next
changes (rent for the extra bytes, about 0.28 SOL) and raise `MAX_LEN` to match:

```
solana program extend 5W8BS9j9ZFH7Uscjq2Sh7tU5SVmvf7Ay3fJMDjTnRPCC 40000 -u devnet -k .keys/deployer.json
MAX_LEN=320000 VERIFIABLE=1 scripts/deploy-devnet.sh
```

Deposits stay switched off in the app until then: after the upgrade set `ADD_LIQUIDITY=true` in `.env` and rebuild the api and
web images (`docker compose up -d --build api web`).

## TypeScript

| Component | Version | Notes |
|---|---|---|
| Node.js | 22.22.2 | |
| pnpm | 10.28.0 | workspace; install and run through `flock /tmp/gg-pnpm.lock pnpm ...` on the shared machine |
| TypeScript | 5.9.3 | strict |
| `@solana/web3.js` | 1.99.0 (exact) | v1 API on purpose, to match wallet adapters |
| `@solana/spl-token` | 0.4.15 (exact) | used by the scripts and the end to end test |
| `vitest` | 5.0.3 | SDK tests |
| `fast-check` | 4.10.2 | SDK property tests |
| `litesvm` (npm) | 1.6.0 | end to end test of the SDK against the real binary; uses the `@solana/kit` transaction shape, converted from web3.js `VersionedTransaction` in the test |
| `tsx` | 4.23.15 | runs the devnet scripts |

The SDK has no runtime dependencies other than `@solana/web3.js` and `@solana/spl-token`. The Anchor IDL is vendored as `packages/sdk/src/idl/groundgraph.json` (`pnpm --filter @groundgraph/sdk sync-idl` copies it from `programs/groundgraph/idl/`), and account layouts, instruction accounts and event discriminators are all derived from it.

## Cluster

| Item | Value |
|---|---|
| Cluster | Solana devnet, `https://api.devnet.solana.com` |
| Program id | `5W8BS9j9ZFH7Uscjq2Sh7tU5SVmvf7Ay3fJMDjTnRPCC` |
| Pyth receiver program | `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` |
| Pyth push oracle program (sponsored feeds, shard 0) | `pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT` |
| Devnet rent rate observed | about 5,080 lamports per byte (rent-exempt minimum for a 280,045 byte ProgramData account: 1.4233 SOL) |

Pyth feed ids (USD pairs) are in `packages/sdk/src/constants.ts` (`PYTH_FEEDS`); the sponsored push feed account for each is derived with `pythPushFeedAddress` (seeds `[u16 LE shard, feed_id]` under the push oracle program) and was verified to exist on devnet with the matching embedded feed id.
