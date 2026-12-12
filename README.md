# Arkade prediction markets

Buy and sell binary YES and NO shares backed by test sats on Arkade. A covenant holds the collateral and checks signed results. Funded orders can trade while their makers are offline.

## Try a prediction on regtest

Use Docker Compose, Node.js 22.13 or newer (below 27), and pnpm 10. Run these commands from the repository root.

```sh
git submodule update --init regtest
pnpm install --frozen-lockfile
pnpm regtest:up
```

Open [Arkade Sprint](http://127.0.0.1:41900/demo) and back Comet or Volt. Two temporary wallets create a market, list a share and trade it for 500 test sats. Once the trade is confirmed you can close the tab. Return in the same browser to see the signed result, verified return and transaction receipts. A race takes about 80 seconds.

- The race is simulated. The last digit of the vault funding transaction determines the winner, so the result is knowable in advance. The development oracle signs after close. The trade, collateral and payout are real **regtest** transactions.
- At the default settings the winner receives 1,330 sats and the other side gets 330 sats. Both amounts include the refundable 330-sat deposit. The demo discards its temporary keys after trading, leaving any test balances inaccessible. It never uses your saved wallet.
- For manual trading, open [Markets](http://127.0.0.1:41900/markets), create a test wallet and request sats. The [operator console](http://127.0.0.1:41901) and Executor administration endpoint are loopback-only by default. Never use real bitcoin here.

## Follow a market

Select the bookmark beside a question on [Markets](http://127.0.0.1:41900/markets), or choose **Save market** on its page. Open [Saved](http://127.0.0.1:41900/markets?saved=1) and choose **Results** to check how your picks settled. Saved Sprint rounds show their closing times separately.

Bookmarks store market IDs locally for this network and deployment. Anyone using the same browser profile can see them. You can save markets without a wallet. Restoring a wallet on another device won’t restore bookmarks.

## Follow an order through expiry

Open **Set your own price** on a market. The ticket shows the trade amount and refundable deposit separately. **At market close** uses the exact deadline in the funded market. Choosing a later deadline requires confirmation because someone can still fill your order after the result is known. Previously funded orders keep their original deadlines.

Cancel from **Portfolio → Open orders** to get the remainder back sooner. Otherwise, when the keeper and Executor are running, they can return unfilled orders after expiry while your browser is closed. A partial fill may leave both sats and shares in the order. The return can take time after trading stops.

In **Portfolio → Returned orders**, choose **Verify return**. The browser follows the funding output through renewals and partial fills, then checks the return transaction against your wallet, the remaining sats and the share balance. You can retry if the indexer is still catching up.

## Resume an unfinished market

Reopen [Portfolio](http://127.0.0.1:41900/portfolio) with the original wallet in the same browser and choose **Continue market setup**. You can also reopen **Create** directly.

- If issuance finished, check both shares, the reserve and collateral. Choose **Fund vault and publish** to authorize the deposit.
- If the wallet already signed the deposit, Create checks its original transaction. It can finish that transaction and publish the funded market, or open a matching market that was already published. It never submits a replacement deposit on page load.
- If the interruption came before the wallet saved signed checkpoints, **Check transaction** looks for confirmation. An unconfirmed transaction without checkpoints stays pending. Check wallet activity and keep the draft. With less than a minute before close, Create stops new funding and publication. A funded but unpublished vault can remain locked.

The draft and transaction IDs stay in this browser. Signed checkpoints are encrypted with the wallet key. Keep the browser data until the market opens. A recovery phrase alone cannot restore this draft.

## Find decisions and payouts

Open **Portfolio → Market actions** with the wallet that holds the custom market’s resolver key. The schedule appears even if you sold every share. Older markets may need the separate resolver key saved in the original browser. After the server confirms the close, **Review result** takes you to the decision form with no outcome selected. If you already signed, check delivery or settlement progress instead.

For winning shares held directly in the wallet, **Review payout** opens **Your bets**. The amount covers both outcomes in one transaction. A 50/50 split combines the two balances before rounding. Shares in automatic payout have a separate receipt. Losing shares with no payout stay in **Shares in wallet** until you clear them.

Opening a review never signs a decision or spends shares. Choose **Collect** to redeem the shares shown. If either balance changes before signing, refresh your wallet and review the new amount.

## Recover a manual claim

If the browser closes after you choose **Collect**, reopen **Portfolio** in the same browser with the original wallet. **Pending** checks the saved transaction on load and every 20 seconds. Choose **Check now** to retry sooner. The check reads the transaction and its checkpoints without signing or sending a second claim.

If a submission failed before Arkade accepted it, **Manage verification** lets you pause checks and review collection again. Only use this when you know the original claim failed. Pausing cannot cancel a submitted transaction. Choose **Resume checks** in **Activity** to follow the same transaction again.

**Manual claims** shows the shares redeemed, winnings and transaction ID. **Claim verified** means the indexer confirms the shares came from this wallet, the vault released the correct payout and the wallet received it. The winnings exclude sats already held by the wallet. A losing share can have a verified payout of zero.

Portfolio also checks older claims with a saved transaction ID but missing amounts. An unknown amount stays out of the total until verification succeeds. Use **Verify claim** to check an older saved receipt or **Verify again** to refresh a verified one. Keep this browser’s activity data. A recovery phrase alone does not restore the list of manual claims.

## Sign a result and follow settlement

After trading closes, open your market with its resolver wallet. In **Resolve this market**, choose the winner or a 50/50 split. Review the payout per share, confirm the decision and sign. Changing the outcome or the optional note clears your confirmation. The certificate contains the evidence digest. The note itself stays out of the certificate and the browser’s activity log.

**Your signed result** tracks signing, certificate delivery and vault settlement separately. A delivered certificate can still be waiting for settlement. The keeper can use the certificate to settle if the wallet’s direct submission fails and the required signatures are present.

If you lose the connection, reopen the same wallet in the same browser on the original deployment. Any page retries undelivered results on unlock, on reconnect and every 20 seconds. The wallet verifies the original signature and checks whether the server already has it. Recovery never signs again or submits another vault transaction from your browser. You can also use **Portfolio → Pending → Check now** or **Retry delivery** on the market. Keep the browser data until delivery succeeds. The recovery phrase alone cannot restore an undelivered certificate.

## Recover an interrupted order

If listing stops partway through, reopen [Portfolio](http://127.0.0.1:41900/portfolio) in the same browser with the original wallet. Keep the tab open. Portfolio checks the order history and the original funding output on load and every 20 seconds. If the market still accepts the order, it can finish listing without signing or sending a second deposit. It also recognizes an order that already filled.

Under **Activity → Pending**, a rejected listing can be retried if it is still eligible. **Cancel and return deposit** asks your wallet to return the unlisted order’s original sats and shares. Portfolio checks the return against the indexer before marking it complete. Already listed orders have their own cancellation control under **Open orders**.

The listing request is saved locally before submission. A recovery phrase alone cannot reconstruct an unlisted order. Keep the browser data until the order appears or the deposit returns. Older pending orders with saved terms require a manual retry.

## Set up automatic payout after buying

Open **Portfolio → Automatic payouts** or **Your bets** on the market page. Choose **Set up automatic payout** to review your wallet address and the shares you hold directly. This works on v3 markets with automatic payouts enabled while trading is open or closed and the result is still pending. Shares returned from an order or withdrawn from automatic payout are eligible too.

**Enable automatic payout** moves the shares shown for both outcomes of that market together with one refundable 330-sat deposit. If these are your only tokens, setup reuses the 330 sats reserved by your wallet. Otherwise the wallet keeps its reserve and setup uses 330 available sats. **Keep in wallet** closes the review without moving anything. Shares acquired later stay separate.

To sell before close, choose **Withdraw to cash out** in Portfolio. It returns the shares and deposit to your wallet. If a transfer is interrupted, open **Activity → Pending** in the same browser. Portfolio checks the original transfer against the indexer before marking it confirmed.

## Check an automatic payout

Open [Portfolio](http://127.0.0.1:41900/portfolio) with the wallet that holds the shares, or open **Your bets** on the market page. The automatic payout timeline shows the maximum wallet return before the result and the expected amount once the vault records the result. Both figures include the refundable deposit. After trading closes, **Manage payout** lets you withdraw any shares still awaiting payment if you prefer to collect manually.

Receipts are checked automatically as they scroll into view. **Paid** appears only after verification, once there are no outstanding shares in that payout contract or missing proofs. Each receipt separates winnings from the deposit returned to your wallet. A losing share can still return its deposit.

The browser checks the wallet’s payout address, the transaction that spent each deposit and the amount paid against the resolved vault. It uses the registered market and indexed history, so it can recover receipts without the local trade log. Batch renewals and withdrawals do not count as payouts. If a proof is missing, choose **Retry verification** after the indexer catches up. **Verify again** repeats the check without signing or sending a transaction.

## What runs unattended

The app uses Arkade SDK 0.5.22, compiler 0.2.0 and the integrated arkd signer. The [contracts](contracts/README.md) import reusable [price verification spells](packages/spellbook/README.md). Historical artifacts stay available for existing markets and orders. Keep the original signing service available for legacy contracts that require it.

- Creators fund the initial collateral and vault base. New markets use a 330-sat base by default, down from 1,000. It stays locked after redemption. Buyers and sellers fund their own orders. Complementary bids can mint matched sets without an app wallet.
- [Executor](packages/executor/README.md) renews registered v3 vaults, offers and claim boxes without wallet keys. The regtest stack includes it. Elsewhere, set both `EXECUTOR_URL` and private `EXECUTOR_ADMIN_URL` or leave both unset for local renewal. Only zero-fee renewal is supported.
- Keep one writer running with `WORKERS=all` for matching, result collection, resolution, automatic claims and expiry checks. It submits expired orders to Executor for settlement. New v3 purchases default to automatic payout when workers are enabled. You can opt out before buying.
- Issuing imported markets still requires issuer funds. House quotes require a funded LP. The local faucet tops up test wallets at startup. See the [runbook](docs/operations.md) for recovery, funding and service configuration.

## Verify the build

```sh
pnpm contracts:check
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:browser
pnpm test:browser:renewal
pnpm test:markets --resolve
pnpm demo
pnpm test:all
pnpm regtest:down
```

Run the browser tests with the app up. With at least one listed market, `pnpm test:saved` checks bookmarks, search, separate browser profiles, storage failures and updates between tabs without funding a wallet.

`pnpm test:markets` creates two independent test wallets, funds a custom market, posts a sell order, saves the market before wallet setup, buys the share on mobile and checks both portfolios. Add `--resolve` to wait for the real five-to-seven-minute deadline, sign the result and verify the offline buyer’s payout with the indexer, then reopen Portfolio and check its automatic receipt without the local activity log. The test also interrupts the market page’s proof request and checks that retrying restores the same verified payment. The test wallets are disposable. Run `pnpm regtest:up` before repeating the journey to refill the local faucet if needed.

Run `pnpm test:markets --resolve --manual-claim` to keep the winning share in the wallet. The test follows the creator’s schedule through close, verifies that payout review leaves the share unspent, then collects it and checks the wallet balance and history.

Run `pnpm test:markets --resolve --manual-claim --interrupt-claim` to close the buyer after finalization and withhold the reply. The test delays the indexer proof, checks that the original transaction recovers without another submission, then removes the amounts from the saved receipt and verifies that Portfolio restores them.

Run `pnpm test:markets --expire-order --split-claim` to let a sell order expire offline. The creator verifies the returned share, signs a 50/50 split and collects both outcomes together. The test checks the resulting balance and both share counts against the indexer. To test a split independently of automatic expiry, use `pnpm test:markets --cancel-bid --split-claim`.

Run `pnpm test:markets --resume-create --resolve` to close the creator tab after share issuance, before vault finalization and after publication. The test reopens setup from Portfolio, checks for exactly two transaction submissions and one publication, then trades and verifies the offline payout.

Run `pnpm test:markets --resolve --interrupt-result` to interrupt certificate delivery and verify that Portfolio sends the same signed result after reopening. Use `--keeper-result` in place of `--interrupt-result` to also block the wallet’s direct settlement. Both runs check the creator’s receipt and the offline buyer’s payout.

Run `pnpm test:markets --enable-later --resolve` to buy without automatic payout, enable it in Portfolio, withdraw, then enable it again on the market page. The browser test checks the offline winner’s payout and the losing seller’s deposit return. Omit `--resolve` for a faster check through the second deposit.

Run `pnpm test:markets --expire-order` to leave a sell order open with both wallets offline through the real market deadline. The test checks the returned sats and share against the indexer and the Portfolio receipt. Use `pnpm test:markets --cancel-bid` to cancel a buy order and check that verification recovers from an interrupted indexer request.

Use `pnpm test:markets --interrupt-listing` or `--lost-listing-reply` to interrupt the maker before or after the server accepts the listing. Both check that the original order is listed exactly once after reopening Portfolio. The `--return-unlisted` variant simulates a refusal after funding, verifies the actual regtest return and sells the returned share.

`pnpm test:browser` runs the Sprint demo. It checks mobile and desktop, paused and reduced motion, reopening a confirmed ticket, the actual payout and the market timeline. The renewal variant closes the tab, renews the purchased claim box in a regtest batch without the buyer key and verifies the batch ID and final return on the reopened ticket. `pnpm demo` exercises the four-trader CLI flow. `pnpm test:all` runs the unit, fill-planner and regtest suites. Three live RedStone tests require authenticated gateway access via `REDSTONE_API_KEY`. Signed replay tests run offline from the feed. Stop services with `pnpm regtest:down` to keep local volumes.

## Documents

| Topic | File |
|---|---|
| Protocol: contracts, every spending leaf, settlement math, attestation binding, numeric lifecycle | `docs/protocol.md` |
| Threat model, trust split and per-failure recovery | `docs/threat-model.md` |
| Pins and capability matrix | `docs/compatibility.md` |
| Runbook: regtest, Docker/Dokploy, Mutinynet preflight, backup/restore, upgrades | `docs/operations.md` |
| Performance | `docs/performance.md` |
| Independent reviews: findings and dispositions | `docs/reviews.md` |
| HTTP API | `docs/api.md` |
| Decisions, plan, status | `DECISIONS.md`, `PLAN.md`, `STATUS.md` |
| Research notes (emulator, Polymarket, solver patterns) | `docs/research/` |

## Historical acceptance evidence

This table records the earlier stack. It does not certify the current build on Mutinynet or a hosted deployment.

Statuses: PASS (executed, evidence linked), FAIL, NOT RUN, UNSUPPORTED (not possible on the pinned stack).
E2E commands are `pnpm exec vitest run --config vitest.e2e.config.ts <file>` against the regtest stack;
the full-suite log is `docs/evidence/e2e-regtest.txt`.

| # | Requirement | Status | Evidence | Reproduce |
|---|---|---|---|---|
| 1 | Import a live Polymarket market | PASS | `docs/evidence/polymarket-live.txt` | `LIVE_POLYMARKET=1` + `test/e2e/polymarket-live.test.ts` |
| 2 | Verify historical finalized results live, with provenance | PASS | `docs/research/evidence/polymarket/live-verify-2758339.json` (NO), `live-verify-3409541.json` (YES), `live-verify-4737427.json` (50/50) | `node --import tsx scripts/live/polymarket-proof.ts` |
| 3 | Custom market via API and UI | PASS | `test/e2e/server-flow.test.ts`, `docs/evidence/ui/README.md` | `server-flow.test.ts`; UI steps in the evidence file |
| 4 | Fund wallets and add liquidity | PASS | `docs/evidence/ui/README.md`, `docs/evidence/demo.txt` | `node scripts/regtest.mjs demo` |
| 5 | Issue claims against exact collateral | PASS | `test/e2e/vault-lifecycle.test.ts` (short collateral, unbalanced set, CTRL theft, cap refused) | `vault-lifecycle.test.ts` |
| 6 | Orders: offline-maker fill, partial fill, cancel, expiry, keeper match | PASS | `test/e2e/offers.test.ts` (underpay, skim, min-fill, overspend, short delivery refused) | `offers.test.ts` |
| 7 | Claim transfer and merge | PASS | `test/e2e/settlement-paths.test.ts` (P2P transfer), `vault-lifecycle.test.ts` (merge, over-release refused) | same files |
| 8 | Attested redemption | PASS | `vault-lifecycle.test.ts`, `server-flow.test.ts` (forged certificate refused) | same files |
| 9 | YES, NO, INVALID and timeout settlement | PASS | YES: `vault-lifecycle.test.ts`; NO: replay of Polymarket 2758339 in `docs/evidence/polymarket-live.txt`; INVALID + timeout + early attestation refused: `settlement-paths.test.ts` | same files |
| 10 | Renewal while owners are offline | PASS | `test/e2e/renewal.test.ts`, `claim-box.test.ts`, `offers.test.ts` | same files |
| 11 | Kill and restart at submission boundaries | PASS | `test/e2e/fault-recovery.test.ts` (before/after submit), `test/e2e/finalize-recovery.test.ts` (between arkd accept and finalize) | same files |
| 12 | Redeploy, backup and restore on one volume | PASS | `docs/evidence/docker-redeploy.txt` | `DOCKER_E2E=1` + `test/e2e/docker-redeploy.test.ts` |
| 13a | Collaborative offboard and unilateral exit of BTC | PASS | `test/e2e/withdrawal.test.ts` | `withdrawal.test.ts` |
| 13b | Unilateral exit carrying claims or vault collateral | UNSUPPORTED | SDK: exits handle BTC value only; vaults have no exit path (`DECISIONS.md` 11) | — |
| 14 | Browser UI against regtest | PASS | `docs/evidence/ui/README.md` + screenshots | manual (Playwright-driven) |
| 15 | Performance measured (final code; earlier run kept for comparison) | PASS | `docs/evidence/perf.json`, `docs/evidence/perf-24ccc96.json`, `docs/performance.md` | `node --import tsx scripts/perf.ts` |
| 16 | Unit and property tests (104) | PASS | `docs/evidence/unit.txt` | `pnpm exec vitest run test/unit` |
| 17 | Mutinynet readiness (read-only) | PASS | `docs/evidence/mutinynet-preflight.txt` | `node --env-file=.env.mutinynet.example --import tsx scripts/preflight.ts` |
| 17a | Early source resolution detected (batched finalized reads) and trading halted | PASS | `docs/evidence/early-resolution-screen.txt` (live), `test/e2e/halted-market.test.ts`, `test/unit/server/resolver.test.ts` | `node --import tsx scripts/live/early-resolution-check.ts` |
| 17b | Independent reviews: collateral, oracle, orders, durability | DONE | `docs/reviews.md` (3 high, 11 medium, 9 low: each fixed or documented) | — |
| 18 | Mutinynet transactions: import, activation, LP liquidity, trade, resolve, redeem; imported market resolved by the attestor from Polygon | PASS | `docs/evidence/mutinynet-funded.txt` | `node --env-file=<env> --import tsx scripts/mutinynet-flow.ts` (app running) |
| 19 | Hosted Dokploy deployment | NOT RUN | image and compose tested locally (#12) | `docs/operations.md` |
| 20 | Threshold oracle: 2-of-3 attestors enforced in the vault | PASS | `test/e2e/threshold-oracle.test.ts`, `docs/evidence/polymarket-live.txt` (3 attestor processes) | `threshold-oracle.test.ts` |
| 21 | Categorical markets, nonzero-fee renewal | NOT RUN (not implemented) | `PLAN.md` D4 | — |

## Trust summary

The Arkade signer enforces covenant rules for collaborative transactions. Wallet BTC has a unilateral exit.
Claim value and pooled collateral depend on the signer remaining honest and available and on covenant VTXOs
being renewed before expiry. See the [threat model](docs/threat-model.md) for recovery paths and limits.
