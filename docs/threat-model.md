# Threat model, trust and recovery limits

## 1. What enforces what

| Rule | Enforced by | Evidence |
|---|---|---|
| Unilateral exit of plain BTC VTXOs (CSV + owner key) | Bitcoin consensus after unroll | withdrawal.test.ts |
| Every offchain spend co-signed by the operator | Tapscript signatures and arkd policy | funded regtest paths |
| Covenant rules (collateral, vectors, prices, recipients) | **Arkade signer** before signing a v3 covenant spend. A separate covenant signer handles legacy leaves. | covenant-refusal assertions in vault-lifecycle, offers, renewal, claim-box, settlement-paths |
| Asset conservation / control-asset reissuance | **arkd** asset validation and contract packet checks | vault-lifecycle (mint without collateral refused) |
| Oracle outcome | Signature checked in the covenant. The attestor reads the configured source. | settlement-paths, polymarket-live, sources-replay |
| Close / timeout / offer expiry | Covenant signer wall clock (`OP_CHECKTIME`) | settlement-paths, offers |
| Market listing, order book, keeper scheduling | server (holds no user keys; see §2a for what it can still do) | server-flow, fault-recovery |
| Registered renewals and expiry returns | Executor schedules transactions. The signer enforces exact-value renewal and the maker's committed return. | executor-renewal.test.ts |

Bitcoin validates the signatures and tapscript. The covenant depends on the signer correctly running the
extended opcodes. An attacker who controls the integrated v3 signer key can bypass that service's rules.
The legacy split-signer path requires both the operator's key and the separate signer's key.

## 2a. What a compromised app server can do

The server holds no user keys and cannot sign covenant spends, but it is not powerless:

- **It serves the UI bundle.** Malicious JavaScript can steal a user's keys. Client-side checks (genesis audit,
  binding recomputation, offer asset checks) protect users only when the UI comes from a source they trust:
  a self-built copy of `src/web` or a CLI using `src/core`, pointed at the API.
- **It serves market terms and offer listings.** A trusted client audits them against the indexer before moving
  money; an untrusted client cannot tell forged terms from real ones.
- **It can withhold certificates.** The server handles automatic attestation requests. Without a valid certificate,
  an imported market reaches its timeout and anyone can settle it as INVALID (50/50).
- **It can delay** matching, watch registration and auto-claims. Executor can continue registered work during an
  app outage. A position without a successful renewal can still be swept at batch expiry.
- **In the single-container deployment it holds the attestor key** (`ORACLE_SECRET_KEY` on the app), so it can
  also pick the outcome of imported markets bound to that key, as in the key-compromise row of §3.
- **Its admin port is unauthenticated** and relies on edge protection; anyone past the edge can trigger imports,
  activations, retries and LP liquidity (spending the operator's and LP's own wallets) and hide markets, but
  cannot move user funds.

## 2. Spending authority over pooled collateral

The vault offers covenant payouts for valid merges and redemptions. It has no holder-controlled Bitcoin exit,
and no automatic or owner-only withdrawal of the base. New markets use a 330-sat base by default. Once all
payable claims are redeemed the base stays locked with CTRL. The app issuer, market creator and LP have no
wallet-key path to that remainder. Renewal keeps script, value and assets together in a fresh VTXO.

## 3. Failure scenarios (who keeps what)

| Failure | Plain BTC (wallet, payouts) | Open claims (YES/NO in wallet or box) | Collateral in vault | Orders |
|---|---|---|---|---|
| Server / keeper down | wallet works with reachable arkd | holder can use a trusted client with known terms. Auto-claim waits for keeper. | existing Executor watches can renew. Other vaults still need renewal. | makers can cancel. Executor can finish previously registered work. New expiry returns need keeper registration. |
| Required renewal missed past VTXO expiry | user must renew own coins (wallet settle) or exit | swept claim VTXOs need operator cooperation for recovery | swept vault needs operator cooperation for recovery | swept offers need operator cooperation |
| Attestor down / source unresolved | unaffected | value pending; merge of complete sets always works | stays locked until attestation or the precommitted timeout (INVALID) | trading continues |
| Server withholds the certificate, or source metadata changes (quarantine) | unaffected | at timeout anyone can settle INVALID (50/50); winners lose the difference | paid per the INVALID vector | — |
| Source oracle corrupted (wrong final payout on Polygon) | — | mirrored claims pay the corrupted vector; the attestor cannot repair it | paid out per that vector | — |
| Attestor key compromised / equivocates | — | attacker can pick YES/NO/INVALID for markets bound to that key; **cannot** make a vault pay two vectors (one-shot resolution) | paid per the first resolution submitted | — |
| Executor unavailable | unaffected | wallet claims unaffected. Registered boxes cannot renew through Executor. | remote renewal may be missed, and the app retries its watch | expired return and remote renewal can stall |
| Legacy separate signer unavailable | offchain BTC works if arkd remains available | legacy covenant actions stall | legacy vault actions stall | legacy covenant actions stall. Maker cancellation still uses maker + arkd. |
| arkd censors or disappears | unroll + CSV exit of BTC VTXOs | unilateral exit recovers only the sats in the output, with no claim value | no holder-controlled Bitcoin exit. Recovery of a swept coin requires the operator. | maker may exit the offer's sats after unroll and CSV |
| v3 signer key compromised, or both legacy keys compromised | owner's wallet key still required for its ordinary wallet leaf | covenant-held claims at risk | at risk | at risk |

Long-lived markets rely on an honest and available Arkade signer and successful renewal before each batch
expires. A v3 watch needs the keeper to register it and monitor errors, then depends on Executor availability.
Legacy renewals depend on the local keeper and the original signer configuration.

## 4. Source and oracle trust

- Source trust: Polymarket's UMA/CTF resolution. Mirroring adds local exposure without adding to the source's
  bonds; per-market collateral is capped on-contract (`capValue`, `MARKET_CAP_SETS`).
- Transport trust: each market commits 1 to 3 attestor keys and a threshold (default 1-of-1; `ORACLE_THRESHOLD=2`
  with three keys gives 2-of-3). A quorum only adds independence if the attestors run on separate infrastructure
  under separate operators; three keys in one place are one attestor. Below the quorum, nothing resolves and the
  timeout applies.
  The attestor re-reads the market definition and the finalized CTF payout from ≥ 2 Polygon providers that must
  agree on block hash and values, rejects unknown resolvers/versions/neg-risk/outcome-order changes, and signs a
  message bound to deployment, template, market, claims, outcome order, vector and evidence digest.
- Not a light client: the attestor trusts its RPC providers' view of Polygon finality.
- Neg-risk markets add Polymarket's NegRiskAdapter and its operator to the trusted path: their CTF payout is
  whatever the adapter reports. The attestor still reads only the finalized CTF payout; it does not check how the
  adapter's operator reached it.
- Quarantine: identity changes (resolver, condition, outcome labels or order, question text, protocol version)
  make the attestor refuse (`409 identity`) and the server shows the status; activation of new markets stops for
  unknown profiles. Quarantine is a veto: such a market can only settle INVALID at its timeout.
  The server cannot stop users from minting through the permissionless covenant; the on-contract cap bounds that.
- Early source resolution: once per resolution interval the server reads `payoutDenominator` for every open
  imported market in one batched call per Polygon provider; a finalized payout reported by >= 2 providers halts
  trading in the app until close. Resting covenant offers stay fillable on-contract until their makers cancel
  them, so the halt protects the LP (its offers are cancelled and expire at close) more than other makers.

## 5. Keeper powers

Keepers hold no user keys. The covenants fix the destinations and amounts. Renewals preserve script, value
and assets. Settlements return the remainder to the maker. Matching pays each bid's constrained fill and
locks `qty × unit` in the vault. Auto-claims pay the box owner. The keeper can choose which match to submit
and when to act. It can receive match surplus when it has a configured output.

Executor holds its own service keys and stores contract watches. It cannot change a v3 covenant's payout
or spend a participant's ordinary wallet. Its outage can still delay renewal or settlement. With both
Executor URLs configured, the keeper avoids a parallel local attempt for eligible v3 work. Watch failure is
an operational alert and should be investigated before the VTXO expires.

## 6. Time

Close and timeout read the covenant signer's clock. A misconfigured clock can shift when resolution becomes
available. Arkade rewrites transaction locktime, so the protocol reads explicit covenant deadlines. Bitcoin
enforces CSV exit delays using median time past for time-based exits.

## 7. Known residual risks

1. Oracle equivocation picks the winner of the race to resolve; detected and shown (`conflicting-certificates`).
2. Operator signer rotation: covenant leaves commit to the current arkd key; after rotation, existing contract
   VTXOs need deprecated-signer cooperation to move (not exercised).
3. Fee policy changes can block exact-value renewal. Sponsored renewal for nonzero intent fees is outside
   the verified flow. The current regtest pins use zero fees.
4. A stray coin paid to a vault or offer script is ignored (vault = coin holding CTRL; offers follow their own
   coin lineage) but stays unspendable by the covenants.
5. A halt after early source resolution is enforced by the app only; other clients can still fill resting offers
   until their makers cancel them.
6. Accepted intents and unfinalized Arkade transactions can hold coins in a pending state. The keeper
   retries known finalization with its journaled checkpoints and reconciles the indexer before resubmitting.
   A legacy signer owns the finalization it handles. Unresolved local workflows stay visible in `submitting`.
7. Swept offer coins are marked `gone`; recovering them through the keeper's renewal path is not implemented.
8. The browser audit assumes the indexer keeps a market's genesis and vault transactions for the market's
   lifetime; if it prunes them, money actions on old markets are blocked rather than allowed.
9. Arkade outputs inherit expiry from the inputs they spend. Claims or payouts can therefore arrive close to
   expiry. A holder can renew wallet coins directly or use a registered claim box for unattended claim renewal.
   A historical regtest drill lost unrenewed test coins descended from an old batch.
