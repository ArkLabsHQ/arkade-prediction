# Funded covenant versions

The artifacts in this directory are immutable snapshots. Keep the original SDK key mode and constructor values when reconstructing funded addresses.

| Files | Origin |
|---|---|
| Vault `.v1.json` | Parent of prediction commit `4757935`. The open and resolved vaults have a NUMS-keyed relative timelock leaf. |
| Vault `.v2.json` | Prediction commit `4757935`. The NUMS-keyed leaves were removed and both the addresses and attestation bindings changed. |
| Offer `.v1.json` | The original offer scripts retained for cancellation or settlement. |
| Offer and claim box `.v2.json` | Prediction commit `4757935`. These preserve the pre-migration offer and claim box addresses. |

Both previous vault versions were written to production-format storage without a vault version field. Reconstruct them using a stored script or binding and only accept a matching build. Compiler 0.2.0 and single-operator-key mode apply to newly created vaults.
