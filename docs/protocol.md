# Protocol specification (v3 binary markets)

New markets use v3. Funded v1 and v2 markets keep their original artifacts, signer routing, and terms.

## 1. Participants

| Role | Holds | Can do | Cannot do |
|---|---|---|---|
| Trader | own wallet key (browser/CLI) | sign own inputs; mint, merge, trade, redeem, cancel own offers, withdraw own claim box | move anyone else's coins |
| Maker | offer = funded standing order | go offline after funding; cancel with operator co-signature | change terms of a live offer |
| Liquidity provider (LP) | own wallet. The optional app LP uses `LP_MNEMONIC`. | fund positions, mint sets, post orders | spend vault collateral directly |
| Market creator | participant wallet for custom markets. Imported markets use the app issuer's `OPERATOR_MNEMONIC`. | issue CTRL/YES/NO once, fund the vault and keep the seed sets | reissue claims outside the vault rules or withdraw the vault base |
| Keeper | no user keys. Ephemeral signing keys for local batch swaps. | register Executor watches, run local renewal and settlement paths, match bids, submit resolutions, claim boxes | change a covenant's payout or owner |
| Executor | service cosigner and sealing keys | renew registered v3 VTXOs and return expired v3 offers to their makers | change contract terms or spend the user's wallet |
| Oracle attestor | `ORACLE_SECRET_KEY` in a separate process | sign one payout vector per market binding | change funded terms, pick a vector the vault did not precommit |
| Arkade operator (arkd) | signer key | co-sign offchain transactions and run batch swaps. Its integrated signer runs v3 covenants before signing. | bypass a covenant through the normal signing API |

Custom creation and trading use the participant's own wallet and funds. The app can serve those paths without either server mnemonic. Imported activations and app-managed LP positions still require their respective funded wallets.

## 2. Assets and identity

- **CTRL** (supply 1) is issued in genesis T0 with **YES/NO** (seed supply S each) whose control asset is CTRL
  (`AssetRef.ByGroup(0)`). Asset ids are `(T0 txid, group 0|1|2)`; covenants push the txid byte-reversed.
- Arkade asset validation requires the corresponding control asset in the transaction when reissuing and accounts for assets from each input.
- T1 spends T0's CTRL output directly into the vault with `base + S × unit` sats. The default v3 base is 330 sats.
  `src/core/audit.ts` checks
  T0 (exactly CTRL+YES+NO issued first, further groups only transfers) and T1 (CTRL → vault script, YES/NO delta 0):
  the server before listing, the browser before its first money-moving action on a market (`src/web/verify.ts`,
  which also recomputes the binding from the displayed text). After T1 only vault covenants can spend CTRL.
- Metadata (`apm.market`, `apm.role`) is descriptive only; authority is the asset id + CTRL path.

## 3. Contracts and every spending leaf

The SDK loads the arkadec v3 artifacts in single-operator-key mode. The Arkade operator's signer evaluates the
embedded Arkade Script for covenant transactions and intent proofs before signing with the contract-specific key.
Bitcoin validates the resulting tapscript and signatures. Legacy covenant leaves use both the operator's key
and a separate covenant signer. Native and legacy covenant inputs cannot share a transaction.

### MarketVault (open market) — `contracts/src/market_vault.ark`
| Leaf | Who signs | Outputs allowed | Effect on claims |
|---|---|---|---|
| `mint(n)` | Arkade signer (anyone may submit) | out0 = same script, value +n·unit, holds exactly CTRL, value ≤ cap | YES and NO each +n |
| `merge(n)` | Arkade signer | out0 = same script, value −n·unit, CTRL kept | YES and NO each −n (burned) |
| `resolveYes/No/Invalid(evidence, sigs[3])` | Arkade signer after `checkTime(closeAt)` and a threshold of attestor signatures over the bound message | out0 = the precommitted ResolvedVault script, same value, CTRL kept | none, vector fixed from now on |
| `timeout()` | Arkade signer after `checkTime(timeoutAt)` (if set) | out0 = ResolvedVault(INVALID), same value | none |
| `renew()` | Arkade signer on a registration intent | paired intent output keeps script, value and assets | none (YES/NO delta forced 0) |

### ResolvedVault(vector) — `contracts/src/resolved_vault.ark`
| Leaf | Who | Allowed | Effect |
|---|---|---|---|
| `redeem(y, n)` | Arkade signer | out0 = same script, value − floor((y·n₀ + n·n₁)·unit / D), CTRL kept | burns y YES + n NO |
| `renew()` | intent only | tunnel | none |

No vault contract has a holder-controlled Bitcoin exit. Each payout leaves its remainder in the vault.
After the last payout the base stays locked with CTRL. There is no automatic withdrawal of that base.

### SellOffer / BuyOffer — `contracts/src/{sell,buy}_offer.ark`
| Leaf | Who | Allowed | Effect |
|---|---|---|---|
| `fill(qty)` | Arkade signer, maker may be offline | output at the **offer's own input index** is a continuation with the same script and accumulated proceeds, or on final fill the maker's committed P2TR. Price, minimum fill, expiry and reserve are enforced. | units move to taker |
| `settle()` | anyone after `expiresAt` | output at own index = maker's committed script; value and assets preserved (OP_TUNNEL 6) | returned to maker |
| `renew()` | intent only | tunnel | none |
| `cancel` | maker + arkd (tapscript) | anything | maker takes everything back |
| `unilateral` | maker after CSV | maker's own Bitcoin spend after unroll | output sats recovered, no claim assets |

### ClaimBox(owner) — `contracts/src/claim_box.ark`
| Leaf | Who | Allowed | Effect |
|---|---|---|---|
| `claim()` | anyone, only as input 1 next to a ResolvedVault of this market at input 0, 2 inputs total | out1 = owner's committed script with ≥ released collateral + box sats, no assets | all claims burned at the fixed vector |
| `renew()` | intent only | tunnel | none |
| `withdraw` | owner + arkd | anything | owner takes claims back |
| `unilateral` | owner after CSV | L1 | carrier sats only |

### Background execution

With Executor configured, the keeper registers funded v3 vaults, offers and claim boxes for exact-value batch
renewal. At offer expiry the keeper registers the settlement watch. Executor can complete a registered action
while the app is offline. The keeper still detects new positions and expiry, matches bids, handles certificates,
and triggers vault resolution and claim-box payouts. Legacy contracts, or deployments without Executor, use the
local keeper for renewal and expired-order returns. A failed remote watch is retried and surfaced in health.

## 4. Settlement mathematics

- Unit `u` (sats per complete set, even). Vector `(n₀, n₁)/D` with non-negative integers, `n₀ + n₁ = D > 0`.
  Binary vaults precommit YES `(1,0)/1`, NO `(0,1)/1`, and INVALID `(1,1)/2`.
- Redemption pays `floor((y·n₀ + n·n₁)·u / D)` and merge pays `k·u`. With `u` even, every binary payout is exact,
  so residual = vault base only. Splitting a position into many small redemptions can only lose rounding,
  never gain (floor per redemption). Exact integer math: `src/core/payout.ts` (bigint), covenant BigNum.
- The covenants charge no fees. Takers pay the offer price. Match surplus `qty·(p_yes + p_no − u)` goes to
  the keeper's configured output when it is at least 330 sats. With no keeper output or an amount below 330 sats,
  it stays with the YES bid.
- Carrier sats (≥ 330 per asset-bearing VTXO) are separate from collateral: vault value = base + u·sets.

## 5. Attestation binding

`message = sha256("APM/attest/v1" ‖ binding ‖ evidence ‖ num2bin(n₀,8) ‖ num2bin(n₁,8) ‖ num2bin(D,8))`,
recomputed inside `resolve*` and verified with `OP_CHECKSIGFROMSTACK` against each of the vault's three attestor
slots. An empty signature counts 0; an invalid one fails the script; at least `threshold` must verify. A single
attestor fills all three slots with its key and threshold 1; above threshold 1 the vault refuses repeated keys,
because it counts slots and one attestor could otherwise fill two (tests: threshold-oracle).
`binding = taggedHash("APM/market/v1", canonical JSON of {network, arkd signer, covenant signer, template
fingerprints, market id, definition hash (question, rules, outcomes, close, timeout, source identity), unit,
CTRL/YES/NO ids, outcome labels, oracle keys/threshold/epoch, timing})`. The binding field for the covenant
signer keeps the name `emulatorSigner` for compatibility. `evidence` is the digest of the source's resolution
record. For Polymarket, the resolver selects a finalized Polygon block and each attestor re-reads that block
to agree on the chain, CTF condition and payout. A certificate for another market, network, template, key,
epoch, vector or outcome order fails the covenant check. Claim burns prevent double payment.

## 6. Time

| Clock | Used for | Enforced by |
|---|---|---|
| Covenant signer clock (`OP_CHECKTIME`) | market close, timeout, offer expiry | Arkade signer for v3, separate signer for legacy leaves |
| arkd batch expiry (`expiresAt`, seconds) | VTXO renewal deadline | arkd sweeper. Executor or the local keeper schedules renewal before expiry. |
| Bitcoin MTP (CSV seconds) | unilateral exit delays, checkpoint delay | Bitcoin consensus |
| Source chain finality | resolution evidence | attestor (Polygon `finalized` tag, ≥ 2 providers) |
Arkade tx locktime is rewritten by arkd, so `tx.time` is never used as a deadline.

## 7. Numeric lifecycle

The [lifecycle test](../test/e2e/actions-lifecycle.test.ts) explicitly uses a 1,000-sat unit and a 1,000-sat
base. The example uses those fixture values.

| Step | Vault | Notes |
|---|---|---|
| operator opens vault with 1 seed set, base 1000 | 2,000 | operator holds 1 YES + 1 NO |
| LP mints 20 sets | 22,000 | LP holds 20 YES and 20 NO |
| LP posts asks 10 YES @600, 10 NO @450; goes offline | 22,000 | asks hold units + 330 sats each |
| Alice buys 4 YES (2,400); Bob buys 3 NO (1,350) | 22,000 | LP proceeds accumulate inside the asks |
| Carol bids YES @550×5, Dave bids NO @480×5; keeper mint-matches 5 | 27,000 | 5×(550+480−1000) = 150 surplus < 330 stays with Carol's bid |
| LP merges 5 sets | 22,000 | LP gets 5,000 |
| oracle attests YES; vault → ResolvedVault(YES) | 22,000 | one-shot |
| Alice redeems 4 YES | 18,000 | 4,000 paid |
| Carol redeems 5 YES | 13,000 | 5,000 paid; remaining 12 winning YES (LP 11 + operator 1) back 12,000 + base 1,000 |

## 8. Serialization and bottlenecks

- One vault VTXO per market serializes mint, merge, resolution and redemption. Ordinary trades use order VTXOs and leave the vault untouched.
- No sharded collateral: shared backing across shards would need cross-shard accounting that the verified stack
  does not provide; fungible claims could otherwise drain one shard.
- The local keeper groups renewal targets into batches and submits them as the single writer. Executor owns the
  submission and retry state for remote watches.
