import { SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { expect, it } from "vitest";
import { postOffer, walletParty } from "../../src/core/actions.js";
import { renewCovenantVtxos } from "../../src/core/renewal.js";
import { offerTermsToJson, type OfferJson } from "../../src/shared/api.js";
import { fillWithRetry } from "../../src/web/chain.js";
import { hasIndexedOutput } from "../../src/core/confirmation.js";
import { connectArkade, faucet, indexerProvider, newWallet, waitFor } from "./env.js";
import { assetBalance, coinAt, network } from "./market.js";

it("fills a stale quote once after a batch renewed the seller's offer", { timeout: 180_000 }, async () => {
    const ark = await connectArkade();
    const ctx = { ark, net: network(ark), indexer: indexerProvider };
    const [seller, buyer] = await Promise.all([newWallet(), newWallet()]);
    try {
        for (const { wallet } of [seller, buyer]) {
            await faucet(await wallet.getAddress(), 20_000);
            await waitFor(async () => (await wallet.getBalance()).available >= 20_000, { what: "funded trader" });
        }
        const { assetId } = await seller.wallet.assetManager.issue({ amount: 1n });
        await waitFor(async () => (await assetBalance(seller, assetId)) === 1n, { what: "share" });
        const maker = await walletParty(seller.wallet, seller.identity);
        const taker = await walletParty(buyer.wallet, buyer.identity);
        const terms = {
            side: "sell" as const, maker: await seller.identity.xOnlyPublicKey(), makerScript: maker.script,
            priceSats: 500n, minFill: 1n, reserveSats: 330n, assetId, expiresAt: 0n, exitDelaySeconds: 512n,
        };
        const { txid, contract } = await postOffer(ctx, maker, terms, 1n);
        const coin = await coinAt(contract.pkScript, "open offer", txid);
        const now = new Date().toISOString();
        const quote: OfferJson = {
            id: txid + ":" + coin.vout, marketId: "test", outcome: "yes", terms: offerTermsToJson(terms),
            script: hex.encode(contract.pkScript), remaining: "1", status: "open", createdAt: now, updatedAt: now,
            coin: { txid, vout: coin.vout, valueSats: "330", assets: [{ assetId, amount: "1" }] },
        };
        await renewCovenantVtxos(ark, [{ coin, contract }], SingleKey.fromRandomBytes().signerSession());
        await waitFor(async () => (await indexerProvider.getVtxos({ scripts: [quote.script], spendableOnly: true }))
            .vtxos.some(v => v.txid !== txid), { what: "replacement offer" });
        const attempts: string[] = [];
        const fill = await fillWithRetry({ ...ctx, beforeSubmit: p => { attempts.push(p.txid); } }, taker, [quote],
            { side: "buy", qty: 1n, bound: 500n, assetId, takerScript: hex.encode(taker.script) });
        expect(attempts).toHaveLength(2);
        expect(fill).toMatchObject({ txid: attempts[1], retried: true, notional: 500n, qty: 1n });
        expect(await hasIndexedOutput(indexerProvider, attempts[0]!)).toBe(false);
        await waitFor(() => hasIndexedOutput(indexerProvider, fill.txid), { what: "indexed payment" });
        await waitFor(async () => (await assetBalance(buyer, assetId)) === 1n, { what: "delivered share" });
    } finally {
        await Promise.all([seller.wallet.dispose(), buyer.wallet.dispose()]);
    }
});
