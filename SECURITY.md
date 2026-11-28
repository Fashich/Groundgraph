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
