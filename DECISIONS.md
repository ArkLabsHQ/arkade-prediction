# DECISIONS

Each entry: decision, reason, rejected alternatives. Newest last.

1. **Pins.** arkd v0.9.27 (digest pinned), emulator v0.0.10 (= live Mutinynet emulator version, 2026-12-02),
   @arkade-os/sdk 0.4.78 (npm latest = master release tag), arkadec built from arkade-os/compiler@e9703e7
   (no stable release; only `v0.1.0-test`), arkade-regtest@282ad98 as submodule `regtest/`.
   Rejected: emulator v0.0.8-rc.0 (the regtest default at 8afc1eb), older than what Mutinynet ran.
2. **Regtest isolation.** Compose project `apm-regtest`, container prefix `apm-`, host ports 37xxx, driven by
   `infra/regtest/stack.env`. Never `clean --prune` (machine-wide volume prune; shared host).
3. **Seconds-denominated locktimes on regtest** (tree expiry 7168 s, exits 512 s, boarding 1024 s).
   Reason: with block values arkd v0.9.16's indexer reports `expiresAt = createdAt + N seconds` while the
   sweeper counts N blocks; every expiry consumer (CLI, SDK, emulator OP_PUSHEXPIRY) then misreads expiry.
   Tree expiry >= 6000 s because the SDK enforces a regtest batch-expiry floor (`batchExpiry.ts:10`).
4. **Regtest intent fees = 0**, mirroring Mutinynet's advertised policy. Renewal paths still let a keeper add
   its own fee input; nonzero-fee renewal gets its own test.
5. **Contract state lives in VTXO value + held assets; scripts are constant.** arkadec's `new C(args)` accepts
   only constructor params/literals (runtime args need "dynamic taproot reconstruction", stability_offer.ark).
   Continuations use `output.scriptPubKey == input.current.scriptPubKey` plus witness version 1.
6. **Claims are native Arkade assets; issuance authority = control asset locked in the market vault.**
   arkd v0.9.16 requires the control asset to be *spent* for any reissuance (tx_validation.go:109-145) and
   exact input declarations (no silent inflation). Every vault spend path constrains YES/NO/CTRL deltas,
   because any spend of CTRL would otherwise authorize reissuance in the same tx.
7. **Genesis in two txs.** T0 issues CTRL(1) + YES/NO(seed) with control = CTRL (ByGroup); T1 spends T0's
   CTRL output directly into the vault with seed x unit collateral. Asset ids are fixed by T0, so the vault
   script can name them (one tx cannot: the vault script would depend on its own txid). Activation audits
   T0/T1 from indexer data; after T1 only vault covenants can reissue.
8. **One-shot resolution to precommitted ResolvedVault scripts** (YES [1,0]/1, NO [0,1]/1, INVALID [1,1]/2).
   The open vault moves its whole balance once; redemptions then use the vector fixed in the script, so an
   equivocating oracle can pick the winner but cannot make the vault pay two vectors (insolvency).
   Rejected: per-redemption oracle signatures (equivocation => inconsistent payouts across redemptions).
9. **Attestation is verified in the covenant:** message = sha256("APM/attest/v1" || binding || evidence ||
   num2bin(n0,8) || num2bin(n1,8) || num2bin(D,8)); binding commits network, keys, templates, market, terms,
   claim ids, source and oracle policy. Rejected: compiler example pattern of verifying a caller-supplied hash.
10. **Timeout = precommitted INVALID vector** (50/50 per complete set) after `timeoutAt` (emulator clock),
    mutually exclusive with attested resolution because both consume the same open vault.
11. **Vaults have no exit path.** Any exit path a key can sign could withdraw collateral backing other holders.
    arkd v0.9.27 and later accept an output with no exit path in a batch registration request and as a boarding
    input, so the keeper renews vaults through batch swaps (12). Consequence: pooled collateral exits only with
    the operator; claims' economic value depends on arkd + emulator (documented in threat model).
    Next step if needed: CSV + anyone-key + emulator-tweaked L1 covenant via SubmitOnchainTx (untested upstream).
12. **Keeper renewal** = emulator-signed intent proof tunnelling each covenant VTXO (vin k+1 -> vout k), musig
    session key only, forfeits co-signed by the emulator. Proven for the CTRL-holding vault (renewal.test.ts).
13. **Node EventSource** via the `eventsource` package + `configureEventSource` (SDK batch streams are SSE).
14. **User keys stay in the browser.** The UI derives the wallet from a mnemonic kept in localStorage encrypted
    with PBKDF2-SHA256 (600k iterations) + AES-GCM and signs every user transaction client-side. The server holds
    only its own operator and LP wallets. Offline actions on users' behalf go through covenants that need no
    user key (offers, claim boxes, keeper renewal). Rejected: server-held user keys or unrestricted delegation.
15. **Claim boxes for offline payout.** A holder can park claims in a `claim_box` covenant that anyone may renew
    (tunnel) or redeem after resolution, paying everything to the owner's committed script. Keeps the "auto-claim
    while offline" promise without giving the keeper spending authority.
16. **Separate attestor process.** `src/oracle/main.ts` holds the oracle key, pins network/operator/emulator,
    re-reads the source itself and signs only finalized CTF payouts; the server relays certificates and verifies
    them against the market's pinned key before use. Rejected: signing inside the app server (one compromise
    would control both funds routing and outcomes).
17. **Single writer per volume.** A SQLite lease with a fencing token; every workflow transition is a conditional
    update on (id, state, token). API-only processes (`WORKERS=none`) may share the volume.
    Rejected: multi-writer with row locks (SQLite) or an external coordinator (operational weight for a PoC).
18. **Write-ahead submission and reconciliation.** Keeper workflows record txid + input outpoints before
    submitting; on restart the indexer classifies them as landed / not-submitted / lost / unknown, so a crash on
    either side of submission never duplicates a match or a resolution (fault-recovery.test.ts).
19. **The vault is the coin that holds CTRL.** Coins paid to a vault script by anyone else are ignored by client
    actions and server reconciliation (they would otherwise make vault lookups ambiguous).
20. **Final offer fill pays the maker directly.** A zero-asset continuation would make the emulator's asset
    opcodes fail ("no asset packet vin=0"); expiry settlement tunnels value and assets to the maker.
21. **Coin selection reads the indexer**, minus a process-wide recently-spent set (5 min TTL), and retries while the
    indexer catches up. Rejected: the SDK wallet cache, which lagged behind covenant spends and double-selected.
22. **Genesis may carry existing assets** as transfer groups after the three issuance groups (ByGroup(0) still
    names CTRL). The admission audit requires exactly three issuance groups and transfers only after them.
23. **Polymarket profile = CTF v1 binary only.** conditionId recomputed from resolver + questionId, payout read at
    the Polygon `finalized` tag from >= 2 providers that must agree, resolver allowlist, neg-risk and non-binary
    rejected, Gamma treated as untrusted discovery data. Imported markets time out to INVALID
    `IMPORT_TIMEOUT_DAYS` (default 60) after close.
24. **Packaging for Dokploy.** One image for app and attestor, explicit variable passthrough in `compose.yaml`
    (Dokploy passes only referenced variables), named volumes, the HTTP port `expose`d rather than published
    (the local override publishes it), secrets via environment or `*_FILE`, no build arguments.
25. **Offers are tracked by coin lineage, not by script.** Refresh follows the tracked outpoint through its
    spending Arkade tx (input index via the checkpoint txid, continuation at the same output index) or its renewal
    batch, recording one trade per hop. Rejected: "newest unspent coin at the script", which let anyone hijack an
    offer's tracking by paying a stray coin to its public script.
26. **Failed workflows re-arm.** Ids are deterministic, so `enqueue` revives a failed row after a growing cooldown
    (2 min to 1 h), keeping recorded progress and dropping per-attempt fields; `lost` submissions rebuild from
    fresh state. Multi-step workflows record the in-flight step, so a landed sub-transaction is progress, not
    completion. Rejected: terminal failure (a contended resolve left markets unresolvable).
27. **Interrupted arkd submissions are finalized, not resubmitted.** arkd v0.9.16 marks inputs spent on accept,
    creates outputs on finalize, and refuses a duplicate submission; finalization is keyed by txid and repeatable.
    The keeper stores signed checkpoints before finalizing and repeats finalization on recovery
    (finalize-recovery.test.ts crashes between accept and finalize and observes exactly this).
    Reconciliation decides from the inputs and outputs, never from the transaction's presence alone: arkd also
    lists submissions it recorded and then failed.
28. **Clients audit markets themselves.** `src/core/audit.ts` (shared by server and browser) checks genesis and
    vault from indexer data; the browser also recomputes the binding from the text it displays and checks every
    offer leg's asset and script. This protects users of an independently served UI; a compromised server that
    serves the UI bundle is out of reach of any client check (threat model §2a).
29. **Early source resolution halts trading.** One batched `payoutDenominator` read per Polygon provider per
    interval screens open imported markets; a finalized payout reported by >= 2 providers, confirmed by the full
    verifier, sets `source-final` and the market shows `halted` until close (also when a certificate arrives
    early). LP offers expire at close and are cancelled on halt. The covenant still refuses resolution before
    close: making early resolution possible would change the template.
30. **The attestor checks what it signs.** Besides the source identity it requires the definition's outcome labels
    (in order) and question to match the live source, so a server cannot obtain a certificate for a mirror with
    swapped labels or a negated question.
31. **E2E funding comes from fresh notes, and the suite mines first.** Coins inherit the batch expiry of what
    they spend, so funding tests from the stack's long-lived CLI wallet produced coins that were swept mid-test.
    Each test process now redeems a small operator note into a new batch through an SDK wallet (with deadlines),
    and the e2e global setup mines 12 blocks so arkd's sweeper can reclaim expired batches; without blocks its
    liquidity drained until batches stalled.
32. **Threshold attestation in the vault (template v2).** The vault has three attestor slots and a threshold; each
    resolve leaf counts valid `OP_CHECKSIGFROMSTACK` results (empty signature = absent) and requires the quorum.
    Repeated keys are allowed only at threshold 1 and refused on-chain above it, because the vault counts slots.
    Attestors sign evidence for a block the resolver pins, so their messages match. Markets on the retired
    single-key template are marked failed by migration 3. Rejected: per-pair leaves (9 resolve leaves) and
    MuSig/FROST aggregation (one signature would hide which attestors agreed and needs interactive signing).
33. **Pins and endpoints are optional.** On Mutinynet the server and attestor default to Arkade's published Ark
    server and emulator hosts and the SDK's Esplora URL, read the operator key from `/v1/info`, and use the SDK's
    per-network emulator pin (never the emulator's self-report). Explicit pins remain as overrides. Safety against
    a silent key change comes from the volume identity guard. Regtest keeps explicit endpoints (local ports).
34. **One container for a proof of concept.** `ORACLE_SECRET_KEY` on the app starts the attestor as a supervised
    child bound to `127.0.0.1`, as the market's only key (1-of-1). It stays a separate process holding the key, but
    the app operator now also controls resolution of imported markets; separate attestors (`compose.attestors.yaml`)
    remain the way to a quorum that adds independence.
35. **Admin API on its own port, without a token.** `/api/admin` and the operator console are mounted only on
    `ADMIN_PORT`, which the deployer protects at the edge; the public port returns 404 for them. Browser requests
    that `Sec-Fetch-Site` marks cross-site are refused, so edge credentials cannot be ridden by another page.
    No `Host` allowlist: the edge routes by host, and the container port is not published.
36. **Mirror Polymarket broadly.** Neg-risk outcomes (most of Polymarket's catalogue) are binary CTF conditions whose
    oracle is the NegRiskAdapter (`conditionId = keccak(adapter, questionID, 2)`, checked on live markets), so they
    settle through the same `payoutNumerators` read. They are admitted only when the adapter is in
    `POLYMARKET_RESOLVERS`; "Other" placeholders and markets with missing flags stay refused, because their meaning
    can change. A `negRiskAdapter` key is added to the hashed protocol only for those markets, so no existing
    `versionHash` moves. Discovery is ordered by 24-hour volume, and the LP's opening asks are the source's
    reference price plus 2% per side (fixed asks remain the fallback, and both legs must sum above the unit).
    Sports markets close at Polymarket's `endDate`, which is the game start (`gameStartTime`); Polymarket clears
    its own book then (`clearBookOnStart`), and our LP never reprices, so in-play trading would only let informed
    takers drain it. Resolution still follows the game, from the finalized CTF payout.
    The LP follows the refreshed source odds: an ask that drifts by 3% of the unit or more is cancelled on-contract
    and what is left of it re-posted at the new price (`lp-reprice`, two transactions per ask).
    Import skips markets whose `gameStartTime` has passed (`started`) or whose reference price is at least 0.98
    (`decided`): a halted import holds an `IMPORT_MAX_ACTIVE` slot until its close, which for sports can be a week
    after the game (Polymarket 5175509 was activated after it had already settled).
37. **ECDSA attestor keys.** Attestor slots also take the emulator's extended keys (0x10 ECDSA/secp256k1, 0x11
    ECDSA/P-256, each + a compressed key), so HSM, cloud-KMS or passkey attestors can sign our 32-byte attestation
    message. The SDK checks `pubkey` parameters for 32 bytes, so such sets use `market_vault_anykey` (the vault with
    `bytes[3] oracles`, derived by `contracts/build.mjs`); all-Schnorr sets keep the original vault byte for byte,
    so existing markets need no migration. High-S ECDSA is accepted, as the emulator does.
38. **Price markets settled by the oracle's own signatures (RedStone).** `PriceVault` keeps the market vault's
    collateral and claim paths but resolves from signed price reports instead of our attestors. RedStone nodes each
    sign their own observation (`keccak256(feedId ‖ value ‖ tsMs ‖ 0x00000020 ‖ 0x000001)`, ECDSA/secp256k1), so
    each of the 5 committed signer slots carries its own value, and a side wins when 3 signers' values fall on it
    for one exact round `settleAtMs` (RedStone rounds fall on 10 s boundaries): the median. One round, not a window,
    because a window lets whoever resolves pick, per signer, the round that suits a side. The cost is liveness: the
    free gateway serves only the latest round and sometimes skips one, so the keeper must capture the round while it
    is live; a missed round ends in the precommitted 50/50 timeout rather than in a choosable outcome. Signer keys are committed in full (the emulator has no ecrecover);
    they are recovered from the gateway's own signatures. The slots are unrolled because a loop counter under a
    bound message compiles to OP_PUT, which the pinned SDK cannot load. Chosen first because RedStone's latest
    values are public; Pyth Pro and Chainlink Data Streams need paid keys.
39. **Up/Down markets without a trusted strike.** `UpDownVault` commits a start and an end RedStone round instead of
    a strike. Up needs a witness x with a quorum of end prices >= x and a quorum of start prices <= x, which holds
    exactly when median(end) >= median(start); Down mirrors it with end < x and start >= x, so only one side is
    ever provable. The vault can therefore open before the start, as Polymarket's Up/Down markets do.
40. **Up/Down mirrors run by the server.** With `UPDOWN_ENABLED`, the server lists Polymarket's crypto Up/Down
    events (gamma `tag_slug=up-or-down`, slug `{asset}-updown-{window}-{startUnix}`), opens an `UpDownVault` for
    each before its start (signer set read once from a live RedStone round and kept in the workflow payload, since
    it fixes the vault address), captures the start and end rounds from both public gateways every 2 s while they
    are live (`price_rounds`), and resolves once both have a quorum; otherwise the vault's 50/50 timeout applies.
    They keep `kind = 'polymarket'` and are told apart by `oracle_policy = 'redstone'`, because the markets table's
    CHECK on kind cannot be changed without rebuilding a table four others reference. LP asks expire at the start
    round. They settle on RedStone, not on Polymarket's Chainlink stream; the rules text says the two can differ.
41. **ZK settlement spike: SP1 Groth16 verifies in a covenant.** Succinct's own SP1 v6.0.0 Groth16 fixture proof
    spends a covenant on the deployed emulator version: the script recomputes the public-values digest from
    `sha256` (top 3 bits cleared, checked byte-wise because the language has no `%`), adds `digest*PUB_1` and
    `nonce*PUB_4` (a zero nonce works: the emulator handles the point at infinity) to a precomputed
    `CONSTANT + vkey*PUB_0 + vkRoot*PUB_3`, and checks the four-pair bn254 pairing. The pinned SDK cannot read
    ECPoint/G2Point artifact types, so `loadProgram` flattens them to the per-field int slots the compiler emits.
    Our own `zk/ctf-payout` proof of the Buccaneers vs. Cowboys payout (`[1, 0]`, circuit v6.1.0, whose
    verifying key differs from v6.0.0's) spends the same covenant. What is still open for native Polymarket
    settlement is anchoring the proven block hash (Ethereum light client such as SP1-Helios, then Polygon's
    checkpoint on Ethereum) and a vault binding the proof's conditionId and payout to a market.
42. **Up/Down mirrors settled on Polymarket's own result.** Polymarket writes each crypto Up/Down result into the
    CTF on Polygon about a minute after the window (resolver `0x58e1…efde`, found from the condition's
    `ConditionPreparation` event), so with `UPDOWN_SETTLEMENT=polymarket` upcoming Up/Down markets, named by slug,
    join each import pass as ordinary CTF mirrors and settle exactly as Polymarket does, through our attestor.
    Gamma omits `resolvedBy` on them, so the resolver is the allowlisted address the conditionId derives from;
    `eventStartTime` stands in for `gameStartTime`, which keeps started windows out and stops LP quotes at the
    start. They count against `IMPORT_MAX_ACTIVE`. `redstone` keeps the in-covenant RedStone vaults.
43. **Our own leftover claims are redeemed.** After a market resolves, the operator's seed set and the LP's unsold
    shares (once its offers have settled back) are redeemed by a one-shot `redeem-own` workflow per wallet, so
    mirrors return their collateral instead of leaving it in resolved vaults.
44. **No subdust outputs.** arkd accepts outputs below dust (`vtxoMinAmount` 1 on Mutinynet) and turns them into
    unspendable OP_RETURN VTXOs. `buildArkadeTx`, which every transaction we build goes through, refuses any
    output under `DUST_SATS` (330, the operator's `dust`). Change, carriers, reserves and match surplus already
    stay at or above it; the guard makes that a rule rather than a property of each builder.
    Bets and offers have the same floor, `MIN_BET_SATS`: a fill must be worth at least 330 sats, and a new offer
    must be worth that in total and per minimum fill, so its min fill defaults to `ceil(330 / price)`. The offer
    covenants enforce it too: every fill moves at least 330 sats, a sell fill takes all or leaves at least 330
    sats of units, and a buy offer closes to its maker once its budget is under max(330, min fill). Offers funded
    under the earlier contracts are marked `legacy` (migration 5): never filled or quoted, only cancelled,
    settled or repriced onto the new contracts. An LP ask whose leftover is under 330 at the new price is not
    repriced.
45. **Kalshi and Manifold mirrors beside Polymarket.** Sources are providers in a list (importer, resolver,
    attestor); imported markets keep `kind='polymarket'` meaning "mirror" and `source_provider` names the source,
    because rebuilding the `markets` table to widen its CHECK constraint on a live SQLite was the riskier change.
    Kalshi pages open markets inside a close window (its `/events` listing has no useful order) and settles on
    Kalshi's `finalized` yes/no; scalar settlements are unsupported. Manifold is play money resolved by each market's
    creator, so it needs `MIN_TRADERS` bettors and a probabilistic (MKT) or CANCEL resolution maps to INVALID 50/50.
    Both read the source twice and require agreement; that catches a torn read, not a dishonest source, and the
    attestor's trust is the source's. Every market carries a browse `section` from its tags and question.
46. **An allowlisted resolver does not authenticate a condition.** Both reporters Polymarket uses are
    permissionless: anyone can `initialize` a question on the UMA CTF adapters and anyone can `prepareMarket` on
    the NegRiskAdapter, so a forged Gamma listing could point an import at a condition the attacker resolves,
    and `POLYMARKET_RESOLVERS` would still pass it. What the chain does bind is the creator: a UMA
    `questionID` is `keccak(ancillaryData || ",initializer:<msg.sender>")` and `questions(questionID).creator` is
    that caller; a neg-risk `marketId` is `keccak(oracle, feeBips, metadata) & ~0xff` and `getOracle(marketId)`
    is the account that prepared it. So `vetSource` reads one of those two, at each provider's finalized head
    across a quorum, and refuses anything outside `POLYMARKET_CREATORS` / `POLYMARKET_NEGRISK_ORACLES` (defaults
    are Polymarket's own, read on Polygon). It runs before activation, so nothing is funded on an unvetted
    condition, and again in the attestor before it signs, which never relies on the server having run it.
    Polymarket's crypto Up/Down resolver has no such binding: it reports for whoever calls it, each caller in its
    own `questionId` namespace (`computeQuestionId(address,bytes32) = keccak(abi.encode(creator, q))`, confirmed
    on chain), and exposes no view naming a condition's reporter. Its only authenticator would be the reporting
    account, which rotates, so it is dropped from the resolver allowlist and `UPDOWN_SETTLEMENT=redstone`
    (in-covenant RedStone rounds with pinned signers) stays the Up/Down path.
47. **Trustless Polymarket settlement: Ethereum + SP1-Helios, receipts, one Groth16 proof (spikes done).** Polygon
    checkpoints on Ethereum commit each block's receiptsRoot, not its stateRoot, so a payout is proven from the CTF
    `ConditionResolution` receipt: receipt → receiptsRoot → Bor checkpoint leaf → `RootChain.headerBlocks[id]` in
    Ethereum storage (ctf-payout lib, verified natively). SP1-Helios v1.3.0 (same sp1-sdk 6.8.1, Fulu-ready) proves
    that storage slot from Ethereum consensus, anchored on a sync-committee hash; 26.6M cycles with no committee
    update, about 22–30M more per ~27 h period, so a 30-day market is about 640M cycles. Recursion composes: an outer
    program verifying an inner compressed proof wraps to the same five-input Groth16 the covenant verifies, and a
    market vault with proof-resolved leaves (spike `zk_market_vault.ark`) settles YES on our proof and refuses the
    other side or another condition. Local CPU proving of Helios ran out of 30 GB of memory, so production proving
    goes to the Succinct prover network or a larger machine. The vault must pin the sync-committee anchor and the
    inner program key itself; upstream checks those in a Solidity contract we do not use.
48. **Limitless (Base) and Opinion (BNB Chain) mirrors.** Both settle on a standard CTF contract that refuses a
    second report, read at a finalized block across two RPCs, and each import is vetted on chain: the conditionId
    must derive from an allowlisted reporter (Limitless's 2-of-11 Safe; Opinion's two adapter contracts, which only
    Opinion's implementation can call) and the questionId. Limitless markets that copy Polymarket are skipped
    (mirrored from Polymarket instead), as are its AMM, neg-risk and head-to-head markets; equal splits it records
    as [50,50]/100 map to INVALID. Opinion's categorical children are tracked as parent-child ids checked against the
    parent, and its API is throttled under its 5 req/s limit. Both are off by default (LIMITLESS_ENABLED,
    OPINION_ENABLED). Limitless offers little beyond Polymarket today but anchors to Ethereum (a later ZK path);
    Opinion adds coverage but rotates oracles (allowlist upkeep) and has no Ethereum anchor.
49. **LP inventory skew and capped refills.** Every share is minted as a YES/NO pair, so one-sided demand leaves
    the LP holding the unpopular side. LP quotes now widen by `LP_SKEW_BPS` per share of net position (NO minus YES,
    wallet plus live asks, capped at 15% of the unit): a higher ask on the side it is short, a lower bid on the side
    it is long. A symmetric shift (raising the short side's bid, cutting the long side's ask) was rejected: a trader
    could fill at the old ask and unwind into the moved quote for a profit. Quotes move one at a time, so an ask that
    would bring the LP's two asks to a unit or less waits for the other leg. A sold-out ask is re-posted from shares
    the LP already holds, else from new sets until `LP_MAX_SETS_PER_MARKET`, which counts every recorded mint and
    bounds the worst-case loss per market. Refills need the same fresh, undecided source price as bids.
