# Security policy

Groundgraph runs on Solana **devnet** only. The program is unaudited and test USDC has no value. See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

## Reporting a vulnerability

Please report privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**.
Do not open a public issue for anything that could put funds, keys or user data at risk.

Include what is affected (on-chain program, SDK, API, indexer, keeper, scorer or web app), how to reproduce it, and what an attacker gains.
You will get a reply within 7 days. There is no paid bug bounty.

## Scope

In scope: everything in this repository and the deployed devnet program `5W8BS9j9ZFH7Uscjq2Sh7tU5SVmvf7Ay3fJMDjTnRPCC`.
Out of scope: third-party services (Pyth, Helius, RPC providers, wallets) and denial of service against the public demo.


## Dependency audit

`pnpm audit --audit-level high` runs in CI, so a new high severity advisory in the npm dependencies fails the build.
Patched versions inside the range the parent package allows are pinned in `pnpm.overrides` (`fast-uri`, `fflate`, `cross-spawn`).
The advisories below have no fix inside that range, and the vulnerable code is not reachable here; they are listed in
`pnpm.auditConfig.ignoreGhsas` in `package.json`. Review this list whenever a dependency is upgraded.

| Package (via) | Advisories | Why it is accepted |
|---|---|---|
| `bigint-buffer` 1.1.5 (`@solana/spl-token`) | GHSA-3gc7-fjrx-p6mg | No fixed release exists. The overflow is in the native addon; pnpm does not run its build script, so the pure JavaScript fallback is used (the services log "Failed to load bindings, pure JS will be used"). |
| `toml` 3.0.0 (`@coral-xyz/anchor` 0.29 through the Pyth receiver) | GHSA-82x6-q7mm-w9cf, GHSA-v5mp-jgw5-2x6j, GHSA-4qx8-w7c3-pj3p, GHSA-9j65-hcg3-gc64, GHSA-9qmh-m7c6-f92p, GHSA-h895-cgqg-jf52 | Only `anchor/dist/*/workspace.js` parses TOML, to read a local `Anchor.toml`; the keeper never uses `workspace` and never parses TOML from outside. |
| `uuid` 8.3.2 (`jayson`, the RPC client of `@solana/web3.js`) | GHSA-w5hq-g745-h8pq | The missing bounds check is in v3, v5 and v6 with a caller supplied buffer; `jayson` only calls `v4()` without one. |
| `stream-json` 1.9.1 (`jayson`) | GHSA-528h-pc64-c93x, GHSA-hqr4-qq8f-hg3x, GHSA-mjw6-4jj6-33hc | Used by the `jayson` server stream parser only; `@solana/web3.js` loads `jayson/lib/client/browser`, which does not import it. |
| `glob` 13 and `minimatch` 10 (`@sentry/bundler-plugins` under the optional `@sentry/node`) | GHSA-3g3m-2fjr-6pw4, GHSA-g3hv-75wg-m249 | No code imports `@sentry/node`: the keeper posts alerts to the Sentry store endpoint itself (`services/keeper/src/alerts.ts`). |

For the Rust workspace, `cargo audit` runs in CI (`ctutils` was raised to 0.4.8 for RUSTSEC-2026-0385). Two
advisories stay open because the fix needs a major version that the Solana SDK pins:

| Crate (via) | Advisory | Why it is accepted |
|---|---|---|
| `crypto-bigint` 0.5.5 (`k256` through `solana-secp256k1-recover`) | RUSTSEC-2026-0387 | Timing differences in constant-time code. On the `solana` target the recover function is a syscall and `k256` is not compiled into the program; nothing in the workspace handles a secret with it. Fixed in 0.7.6. |
| `curve25519-dalek` 4.1.3 (`solana-address`, `ed25519-dalek`) | RUSTSEC-2026-0620 | The arithmetic bug is in the AVX-512 backend, which needs a nightly compiler and an explicit cfg; neither stable builds nor the SBF program use it. Fixed in 5.1.0. |

`cargo audit` also lists unmaintained crates (`ansi_term`, `bincode`, `derivative`, `libsecp256k1`, `paste`) and two
unsound notices (`borsh` 0.9 with zero-sized types, `rustix` xattr helpers), all pulled in by the Solana and Anchor
crates; none is used directly by Groundgraph code.

The scorer's Python dependencies are pinned in `services/scorer/pyproject.toml`; check them with
`uvx pip-audit --path services/scorer/.venv/lib/python3.11/site-packages` after `uv run --extra dev` (last run 30 Nov 2026: no known vulnerabilities after `requests` 2.33.1).

