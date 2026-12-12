import { describe, expect, it } from "vitest";
import { ArkAddress, RestExecutorProvider, arkade, networks } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import resolvedVault from "../../contracts/artifacts/resolved_vault.json" with { type: "json" };
import sellOffer from "../../contracts/artifacts/sell_offer.json" with { type: "json" };
import buyOffer from "../../contracts/artifacts/buy_offer.json" with { type: "json" };
import { CovenantRenewalExecutor } from "../../packages/executor/src/index.js";
import { assetScriptArgs } from "../../src/core/assets.js";
import { offerContract } from "../../src/core/offers.js";
import { arkProvider, faucet, indexerProvider, newWallet, spendableAt, waitFor } from "./env.js";

const executorOptions = {
    url: process.env.APM_EXECUTOR_URL ?? "http://127.0.0.1:41782",
    registryUrl: process.env.APM_EXECUTOR_ADMIN_URL ?? "http://127.0.0.1:41783",
};

async function cancel(id: number): Promise<void> {
    expect(new URL(executorOptions.registryUrl).hostname).toMatch(/^(localhost|127[.]0[.]0[.]1)$/);
    const response = await fetch(`${executorOptions.registryUrl}/v1/admin/delegation/${id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(10_000),
    });
    expect(response.ok).toBe(true);
}

describe("executor covenant renewal", () => {
    it.each(["resolved vault", "sell offer"] as const)("re-anchors a %s after a client restart", async (kind) => {
        expect(new URL(executorOptions.url).hostname).toMatch(/^(localhost|127.0.0.1)$/);
        const provider = new RestExecutorProvider(executorOptions.url);
        expect((await provider.getInfo()).network).toBe("regtest");
        const ark = await arkade.Arkade.connect({ arkade: arkProvider, indexer: indexerProvider, network: networks.regtest });
        const { wallet, identity } = await newWallet();
        try {
            await faucet(await wallet.getAddress(), 20_000);
            await waitFor(async () => (await wallet.getBalance()).available >= 20_000, { what: "vault creator funds" });
            const { assetId } = await wallet.assetManager.issue({ amount: 1n });
            await waitFor(async () => (await wallet.getVtxos()).some((v) =>
                v.assets?.some((a) => a.assetId === assetId && a.amount === 1n)), { what: "vault control asset" });
            const ctrl = assetScriptArgs(assetId);
            const artifact = kind === "resolved vault" ? resolvedVault : sellOffer;
            const contract = kind === "resolved vault"
                ? ark.contract(arkade.programFromArtifact(resolvedVault, { singleOperatorKey: true }), {
                    ctrlTxid: ctrl.txid, ctrlGidx: ctrl.gidx,
                    yesTxid: ctrl.txid, yesGidx: 1n, noTxid: ctrl.txid, noGidx: 2n,
                    unit: 1000n, nYes: 1n, nNo: 0n, denom: 1n,
                })
                : offerContract(ark, {
                    side: "sell", maker: await identity.xOnlyPublicKey(),
                    makerScript: ArkAddress.decode(await wallet.getAddress()).pkScript,
                    assetId, priceSats: 500n, minFill: 1n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 3600),
                    reserveSats: 0n, exitDelaySeconds: 512n, offerVersion: 3,
                });
            const assets = [{ assetId, amount: 1n }];
            const funded = await wallet.send({ address: contract.address, amount: 5000, assets });
            const before = await waitFor(async () => (await spendableAt(contract.pkScript))
                .find((coin) => coin.txid === funded && coin.expiresAt), { what: `funded ${kind}` });
            const beforeExpirySeconds = Math.ceil((before.expiresAt!.getTime() - Date.now()) / 1000) + 10;

            const first = await new CovenantRenewalExecutor(executorOptions)
                .ensure(artifact, contract, { beforeExpirySeconds });
            try {
                const restarted = await new CovenantRenewalExecutor(executorOptions)
                    .ensure(artifact, contract, { beforeExpirySeconds });
                expect(restarted.id).toBe(first.id);
                expect(first.inputs[0]?.script).toBe(hex.encode(ArkAddress.decode(contract.address).pkScript));

                const renewed = await waitFor(async () => (await spendableAt(contract.pkScript))
                    .find((coin) => coin.txid !== funded), { what: `${kind} renewed by executor`, timeoutMs: 180_000 });
                expect(renewed.isSpent).toBe(false);
                expect(renewed.value).toBe(before.value);
                expect(renewed.assets).toEqual(assets);
                expect(renewed.expiresAt!.getTime()).toBeGreaterThan(before.expiresAt!.getTime());
                const { vtxos: [old] } = await indexerProvider.getVtxos({ outpoints: [{ txid: before.txid, vout: before.vout }] });
                expect(old?.isSpent || !!old?.settledBy).toBe(true);
            } finally {
                await cancel(first.id);
            }
        } finally {
            await wallet.dispose();
        }
    });
});

describe("executor expired offer settlement", () => {
    it.each(["sell", "buy"] as const)("returns a %s offer to its maker with a renewal watch already registered", async (side) => {
        expect(new URL(executorOptions.url).hostname).toMatch(/^(localhost|127[.]0[.]0[.]1)$/);
        const provider = new RestExecutorProvider(executorOptions.url);
        expect((await provider.getInfo()).network).toBe("regtest");
        const ark = await arkade.Arkade.connect({ arkade: arkProvider, indexer: indexerProvider, network: networks.regtest });
        const { wallet, identity } = await newWallet();
        const makerAddress = await wallet.getAddress();
        const makerScript = ArkAddress.decode(makerAddress).pkScript;
        const value = 5700;
        const { artifact, contract, assets, funded } = await (async () => {
            try {
                await faucet(makerAddress, 20_000);
                await waitFor(async () => (await wallet.getBalance()).available >= 20_000, { what: "funded maker" });
                const { assetId } = await wallet.assetManager.issue({ amount: 1n });
                await waitFor(async () => (await wallet.getVtxos()).some((v) =>
                    v.assets?.some((a) => a.assetId === assetId && a.amount === 1n)), { what: "issued share" });
                const contract = offerContract(ark, {
                    side, maker: await identity.xOnlyPublicKey(), makerScript,
                    assetId, priceSats: 500n, minFill: 1n, expiresAt: BigInt(Math.floor(Date.now() / 1000) - 3600),
                    reserveSats: 330n, exitDelaySeconds: 512n, offerVersion: 3,
                });
                const assets = side === "sell" ? [{ assetId, amount: 1n }] : [];
                const funded = await wallet.send({ address: contract.address, amount: value, assets });
                return { artifact: side === "sell" ? sellOffer : buyOffer, contract, assets, funded };
            } finally {
                await wallet.dispose();
            }
        })();
        const before = await waitFor(async () => (await spendableAt(contract.pkScript))
            .find((coin) => coin.txid === funded), { what: `funded ${side} offer` });
        const executor = new CovenantRenewalExecutor(executorOptions);
        const renewal = await executor.ensure(artifact, contract, { beforeExpirySeconds: 3600 });
        try {
            const settlement = await executor.ensureOfferSettlement(artifact, contract);
            try {
                expect(settlement.id).not.toBe(renewal.id);
                const restarted = await new CovenantRenewalExecutor(executorOptions).ensureOfferSettlement(artifact, contract);
                expect(restarted.id).toBe(settlement.id);
                const txid = await waitFor(async () => {
                    const { vtxos: [coin] } = await indexerProvider.getVtxos({ outpoints: [{ txid: before.txid, vout: before.vout }] });
                    return coin?.isSpent && coin.arkTxId ? coin.arkTxId : undefined;
                }, { what: "executor spent the expired offer" });
                const received = await waitFor(async () => (await spendableAt(makerScript)).find((coin) => coin.txid === txid),
                    { what: "executor returned the offer to its maker" });
                expect(received.value).toBe(value);
                expect(received.assets ?? []).toEqual(assets);
            } finally {
                await cancel(settlement.id);
            }
        } finally {
            await cancel(renewal.id);
        }
    });
});
