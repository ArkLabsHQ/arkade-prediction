import { ExecutorRequestError, RestExecutorProvider } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import { postOffer, walletParty, type Ctx } from "../../src/core/actions.js";
import { marketContracts } from "../../src/core/market.js";
import type { OfferTerms } from "../../src/core/offers.js";
import { offerTermsToJson, type MarketJson, type OfferJson, type TradeJson } from "../../src/shared/api.js";
import { connectArkade, faucet, indexerProvider, newWallet, spendableAt, waitFor } from "./env.js";
import { registeredMarket, type Trader } from "./flows.js";
import { network } from "./market.js";
import { startServer, type TestServer } from "./server.js";

const executorUrl = process.env.APM_EXECUTOR_URL ?? "http://127.0.0.1:41782";
const executorAdmin = process.env.APM_EXECUTOR_ADMIN_URL ?? "http://127.0.0.1:41783";
const executor = new RestExecutorProvider(executorUrl);
const reserve = 330n;

async function fundedTrader<T>(run: (trader: Trader) => Promise<T>): Promise<T> {
    const { wallet, identity } = await newWallet();
    try {
        await faucet(await wallet.getAddress(), 30_000);
        await waitFor(async () => (await wallet.getBalance()).available >= 30_000, { what: "trader funding" });
        return await run({ party: await walletParty(wallet, identity), key: await identity.xOnlyPublicKey() });
    } finally {
        await wallet.dispose();
    }
}

async function fundedBid(ctx: Ctx, assetId: string, priceSats: bigint, qty: bigint, liveForSeconds = 600) {
    return fundedTrader(async (trader) => {
        const terms: OfferTerms = {
            side: "buy", maker: trader.key, makerScript: trader.party.script, assetId, priceSats, minFill: 1n,
            expiresAt: BigInt(Math.floor(Date.now() / 1000) + liveForSeconds),
            reserveSats: reserve, exitDelaySeconds: 512n, offerVersion: 3,
        };
        const { txid, contract } = await postOffer(ctx, trader.party, terms, qty);
        return { terms, txid, address: contract.address, script: hex.encode(contract.pkScript) };
    });
}

async function listBid(server: TestServer, marketId: string, bid: Awaited<ReturnType<typeof fundedBid>>) {
    const body = JSON.stringify({ marketId, terms: offerTermsToJson(bid.terms), fundingTxid: bid.txid });
    const listed = await waitFor(async () => {
        const result = await server.api<OfferJson>("/api/offers", { method: "POST", body });
        if (result.status === 404) return undefined;
        if (result.status !== 201) throw new Error(`offer registration ${result.status}: ${JSON.stringify(result.body)}`);
        return result.body;
    }, { what: "listed bid" });
    expect(listed).toMatchObject({ status: "open", script: bid.script });
    expect(listed.coin?.txid).toBe(bid.txid);
    return listed;
}

async function watch(address: string, script: string, action: "renew" | "settle", previousId?: number) {
    return waitFor(async () => {
        const details = await executor.getDelegation(address).catch((error: unknown) => {
            if (error instanceof ExecutorRequestError && error.status === 404) return undefined;
            throw error;
        });
        if (!details || details.delegation.status !== "active" || details.delegation.id === previousId) return undefined;
        const template = await executor.getTemplate(details.delegation.templateId);
        expect(template.type).toBe(action === "renew" ? "proof" : "virtual");
        expect(JSON.parse(template.document).inputs[0]?.spend).toEqual({ function: action, leaf: action });
        expect(details.delegation.inputs).toEqual([expect.objectContaining({ address, script, onchain: false })]);
        return details;
    }, { what: `executor ${action} watch at ${address}`, intervalMs: 1000 });
}

describe("keeper without operator or liquidity-provider keys", () => {
    it("uses creator collateral, clears crossing bids and delegates expired-order recovery", async () => {
        for (const url of [executorUrl, executorAdmin]) expect(new URL(url).hostname).toMatch(/^(localhost|127[.]0[.]0[.]1)$/);
        expect((await executor.getInfo()).network).toBe("regtest");
        const server = await startServer({
            port: 37419,
            env: {
                OPERATOR_MNEMONIC: "", LP_MNEMONIC: "", EXECUTOR_URL: executorUrl, EXECUTOR_ADMIN_URL: executorAdmin,
                POLYMARKET_ENABLED: "false", DEV_ENDPOINTS: "false",
            },
        });
        const registrations = new Set<number>();
        try {
            const overview = await server.api<{ wallets: { operator: unknown; lp: unknown } }>("/api/admin/overview", { admin: true });
            expect(overview.status).toBe(200);
            expect(overview.body.wallets).toEqual({ operator: null, lp: null });
            const ark = await connectArkade();
            const ctx: Ctx = { ark, net: network(ark), indexer: indexerProvider };
            const { marketId, terms } = await fundedTrader((creator) => registeredMarket(server, ctx, creator, 600));
            const marketPath = `/api/markets/${marketId}`;
            const created = await waitFor(async () => {
                const r = await server.api<MarketJson>(marketPath);
                return r.status === 200 && r.body.vault.valueSats !== null ? r.body : undefined;
            }, { what: "keeper reconciled creator-funded vault" });
            expect(created).toMatchObject({ status: "open", terms: { vaultVersion: 3 } });
            const { vault } = marketContracts(ark, terms);
            const marketWatch = await watch(vault.address, hex.encode(vault.pkScript), "renew");
            registrations.add(marketWatch.delegation.id);

            const readiness = await waitFor(async () => {
                const r = await server.api<{ components: Record<string, { ok: boolean; detail?: string }> }>("/api/health/ready");
                return r.status === 200 && r.body.components.executor?.detail?.match(/[1-9][0-9]* active/) ? r.body.components : undefined;
            }, { what: "ready keeper with active executor watch" });
            expect(readiness.writer?.ok).toBe(true);
            expect(readiness.executor).toMatchObject({ ok: true, detail: expect.stringContaining("0 failed") });

            const qty = 3n;
            const yes = await fundedBid(ctx, terms.assets.yes, 700n, qty);
            const no = await fundedBid(ctx, terms.assets.no, 500n, qty);
            const yesListing = await listBid(server, marketId, yes);
            registrations.add((await watch(yes.address, yes.script, "renew")).delegation.id);
            const noListing = await listBid(server, marketId, no);
            registrations.add((await watch(no.address, no.script, "renew")).delegation.id);
            const mintMatch = await waitFor(async () => {
                const r = await server.api<{ trades: TradeJson[] }>(`${marketPath}/trades`);
                const matches = r.body.trades.filter((trade) => trade.kind === "mint-match");
                return matches.length >= 2 ? matches : undefined;
            }, { what: "two keeper mint-match trade records" });
            expect(mintMatch).toHaveLength(2);
            expect(new Set(mintMatch.map((trade) => trade.txid)).size).toBe(1);
            expect(mintMatch.map((trade) => trade.offerId)).toEqual(expect.arrayContaining([yesListing.id, noListing.id]));
            expect(mintMatch.every((trade) => trade.qty === String(qty))).toBe(true);
            const matchTxid = mintMatch[0]!.txid;
            const surplus = qty * (yes.terms.priceSats + no.terms.priceSats - terms.unitSats);
            expect(surplus).toBeGreaterThanOrEqual(reserve);
            for (const [bid, amount] of [[yes, reserve + surplus], [no, reserve]] as const) {
                const payout = await waitFor(async () => (await spendableAt(bid.terms.makerScript))
                    .find((coin) => coin.txid === matchTxid), { what: "mint-match payout" });
                expect(BigInt(payout.value)).toBe(amount);
                expect(payout.assets).toEqual([{ assetId: bid.terms.assetId, amount: qty }]);
            }
            const offers = async () => (await server.api<{ offers: OfferJson[] }>(`${marketPath}/offers`)).body.offers;
            const filled = await waitFor(async () => {
                const rows = (await offers()).filter((row) => row.id === yesListing.id || row.id === noListing.id);
                return rows.length === 2 && rows.every((row) => row.status === "filled") ? rows : undefined;
            }, { what: "both bids filled in app" });
            expect(filled.every((row) => row.remaining === "0" && row.coin === null)).toBe(true);
            const continued = await waitFor(async () => {
                const r = await server.api<MarketJson>(marketPath);
                return r.body.vault.outpoint?.startsWith(matchTxid) ? r.body.vault : undefined;
            }, { what: "keeper reconciled new vault" });
            expect(BigInt(continued.valueSats!)).toBe(BigInt(created.vault.valueSats!) + qty * terms.unitSats);

            const expiring = await fundedBid(ctx, terms.assets.yes, 350n, 2n, 18);
            const expiringListing = await listBid(server, marketId, expiring);
            const renewal = await watch(expiring.address, expiring.script, "renew");
            registrations.add(renewal.delegation.id);
            const settlement = await watch(expiring.address, expiring.script, "settle", renewal.delegation.id);
            registrations.add(settlement.delegation.id);
            const settled = await waitFor(async () => {
                const offer = (await offers()).find((row) => row.id === expiringListing.id);
                return offer?.status === "settled" ? offer : undefined;
            }, { what: "keeper reconciled expired bid as settled" });
            expect(settled).toMatchObject({ coin: null, remaining: "0" });
            const tracked = await waitFor(async () => {
                const details = await executor.getDelegation(expiring.address);
                return details.coins.find((coin) =>
                    coin.outpoint === expiringListing.id && coin.status === "spent" && coin.spentBy);
            }, { what: "executor observed its settlement spend" });
            const refunded = await waitFor(async () => (await spendableAt(expiring.terms.makerScript))
                .find((coin) => coin.txid === tracked.spentBy), { what: "expired bid refunded through executor" });
            expect(BigInt(refunded.value)).toBe(2n * expiring.terms.priceSats + reserve);
            expect(refunded.assets ?? []).toEqual([]);
        } finally {
            await server.stop();
            await Promise.all([...registrations].map((id) => fetch(`${executorAdmin}/v1/admin/delegation/${id}/cancel`, {
                method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: AbortSignal.timeout(10_000),
            }).catch(() => undefined)));
        }
    });
});
