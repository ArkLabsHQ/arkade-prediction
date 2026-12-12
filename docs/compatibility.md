# Compatibility and capability matrix

The local stack uses the Arkade operator's integrated signer and a separate Executor service. Earlier evidence linked below records results on earlier versions.

## Current pins

| Component | Pin | Where |
|---|---|---|
| arkd, arkd-wallet, arkd-signer | v0.9.27, image digests pinned | [stack settings](../infra/regtest/stack.env) |
| Executor | v0.0.8, image digest pinned | [regtest Compose](../compose.regtest.yaml) |
| arkade-regtest | submodule `regtest/` at `9a48e98` | [submodule configuration](../.gitmodules) |
| TypeScript SDK | `@arkade-os/sdk` 0.5.22 | [package manifest](../package.json) |
| Compiler | `@arkade-os/compiler` 0.2.0 through `@arkade-os/sdk/compiler` | [contract build](../contracts/build.mjs) |
| Contract artifacts | v3 compiled from `.ark` sources in single-operator-key mode | [current artifacts](../contracts/artifacts), [legacy artifacts](../contracts/legacy) |
| Runtime | Node 24.22.1, image digest pinned | [Dockerfile](../Dockerfile) |

Use the original artifacts and signer configuration for a funded position. Persisted v1 and v2 terms keep their historical scripts and bindings. A deployment volume is pinned to its network and signer identity.

## Capability matrix

| Capability | Scope | Regtest coverage |
|---|---|---|
| Compiled covenant spends | v3 via arkd's integrated signer. Legacy contracts retain their separate signer path. | [Vault lifecycle](../test/e2e/vault-lifecycle.test.ts), [settlement paths](../test/e2e/settlement-paths.test.ts) |
| Native assets | Issue, reissue under a control asset, transfer and burn | [Vault lifecycle](../test/e2e/vault-lifecycle.test.ts) |
| Attestation | Signature verification and threshold attestors for market-bound payout vectors | [Threshold oracle](../test/e2e/threshold-oracle.test.ts) |
| Covenant renewal | The keeper uses local batch swaps when Executor is unconfigured and for legacy contracts. Executor accepts registered v3 vaults, offers and claim boxes. Exact-value renewal requires zero intent fees. | [Renewal](../test/e2e/renewal.test.ts), [Executor renewal](../test/e2e/executor-renewal.test.ts), [claim box](../test/e2e/claim-box.test.ts) |
| Funded offers | Fill, partial fill, cancel, expiry return and keeper mint-matching. Executor can return expired v3 buy and sell offers after the keeper registers settlement. | [Offers](../test/e2e/offers.test.ts), [Executor renewal](../test/e2e/executor-renewal.test.ts) |
| BTC withdrawal | Collaborative offboard and unilateral Bitcoin exit after unroll | [Withdrawal](../test/e2e/withdrawal.test.ts) |
| Claim and vault exit | Unilateral exit of an asset-bearing wallet or offer returns the output's sats. The vault has no holder-controlled Bitcoin exit or automatic base withdrawal. | [Threat model](threat-model.md) |
| External market settlement | The import, attestation and redemption path reads public source data and keeps all funds on regtest in the source replay tests. Profiles restrict eligible markets. | [Source replays](../test/e2e/sources-replay.test.ts), [Polymarket replay](../test/e2e/polymarket-live.test.ts) |
| Signer rotation | Existing scripts commit to the old signer. Moving active positions across signer identities has no verified migration here. | [Operations runbook](operations.md#changing-network-signer-or-attestor) |

## Network differences

| Parameter | Current local regtest | Historical Mutinynet observation |
|---|---|---|
| Unilateral exit delay | 512 seconds | 2048 seconds |
| VTXO tree expiry | 7,168 seconds | Use the indexer's VTXO expiry |
| Intent fees | Configured as zero | Zero in the recorded preflight |
| Covenant signer | Integrated into arkd-signer | Separate signer in the recorded run |

The keeper and Executor use each VTXO's indexed expiry. Configure `RENEW_THRESHOLD_SECONDS` shorter than the VTXO lifetime.

## Historical evidence

The [October 2026 regtest suite](evidence/e2e-regtest.txt), [Mutinynet preflight](evidence/mutinynet-preflight.txt)
and [funded Mutinynet walkthrough](evidence/mutinynet-funded.txt) refer to earlier pins. They establish historical test results only. The current v3 path has regtest evidence and no documented hosted deployment.
