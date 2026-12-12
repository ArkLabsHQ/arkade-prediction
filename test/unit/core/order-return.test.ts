import { Extension, Transaction, asset } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import type { Ctx } from "../../../src/core/actions.js";
import type { AssetAmount } from "../../../src/core/arkadeTx.js";
import { assetIdOf } from "../../../src/core/assets.js";
import { offerContract, type OfferTerms, type Side } from "../../../src/core/offers.js";
import { orderReturn } from "../../../src/core/orderReturn.js";
import { offlineArk, p2tr, transfer } from "./offline.js";

type Outpoint = { txid: string; vout: number };
type Output = Outpoint & {
    script: string;
    value: number;
    assets: AssetAmount[];
    isSpent?: boolean;
    spentBy?: string;
    arkTxId?: string;
    settledBy?: string;
    commitmentTxIds?: string[];
    isPreconfirmed?: boolean;
};

const txidOf = (n: number) => hex.encode(new Uint8Array(32).fill(n));
const idOf = (outpoint: Outpoint) => outpoint.txid + ":" + outpoint.vout;

async function setup(side: Side = "sell") {
    const { ark } = await offlineArk();
    const terms: OfferTerms = {
        side, maker: p2tr().slice(2), makerScript: p2tr(), assetId: assetIdOf(txidOf(9), 1),
        priceSats: 500n, minFill: 1n, expiresAt: 1_900_000_000n, reserveSats: 330n, exitDelaySeconds: 512n,
    };
    const covenant = offerContract(ark, terms).pkScript;
    const shares = (qty: bigint) => qty > 0n ? [{ assetId: terms.assetId, amount: qty }] : [];
    const funding: Output = {
        txid: txidOf(1), vout: 2, script: hex.encode(covenant), value: side === "sell" ? 330 : 1830,
        assets: shares(side === "sell" ? 3n : 0n),
    };
    const outputs = new Map<string, Output>([[idOf(funding), funding]]);
    const transactions = new Map<string, string>();
    const ctx = { ark, indexer: {
        getVirtualTxs: async (ids: string[]) => ({ txs: ids.flatMap(id => transactions.get(id) ?? []) }),
        getVtxos: async (query: { outpoints?: Outpoint[]; scripts?: string[] }) => ({
            vtxos: query.outpoints
                ? query.outpoints.flatMap(outpoint => outputs.get(idOf(outpoint)) ?? [])
                : [...outputs.values()].filter(output => query.scripts?.includes(output.script)),
        }),
    } as unknown as Ctx["indexer"] };

    function spend(prior: Output, options: { destination?: Uint8Array; value?: number; qty?: bigint; checkpointInput?: Outpoint; boundToCheckpoint?: boolean } = {}) {
        const { destination = terms.makerScript, value = prior.value, qty = prior.assets[0]?.amount ?? 0n,
            checkpointInput = prior, boundToCheckpoint = true } = options;
        const checkpoint = new Transaction({ version: 3 });
        checkpoint.addInput({ txid: hex.decode(checkpointInput.txid), index: checkpointInput.vout });
        checkpoint.addOutput({ script: covenant, amount: BigInt(prior.value) });
        const spend = new Transaction({ version: 3 });
        spend.addInput({ txid: hex.decode(txidOf(98)), index: 0 });
        spend.addInput({ txid: hex.decode(boundToCheckpoint ? checkpoint.id : txidOf(97)), index: 0 });
        spend.addOutput({ script: terms.makerScript, amount: BigInt(prior.value) });
        spend.addOutput({ script: destination, amount: BigInt(value) });
        const oldQty = prior.assets[0]?.amount ?? 0n;
        if (oldQty || qty) {
            const ins: [number, bigint][] = oldQty ? [[1, oldQty]] : [];
            const outs: [number, bigint][] = qty ? [[1, qty]] : [];
            if (oldQty > qty) outs.push([0, oldQty - qty]);
            if (qty > oldQty) ins.push([0, qty - oldQty]);
            spend.addOutput(Extension.create([asset.Packet.create([transfer(terms.assetId, ins, outs)])]).txOut());
        }
        for (const tx of [checkpoint, spend]) transactions.set(tx.id, base64.encode(tx.toPSBT()));
        Object.assign(prior, { isSpent: true, spentBy: checkpoint.id, arkTxId: spend.id });
        const credit = { txid: spend.id, vout: 1, script: hex.encode(destination), value, assets: shares(qty) };
        outputs.set(idOf(credit), credit);
        return credit;
    }

    return { terms, funding, covenant, outputs, transactions, spend,
        read: (origin: Outpoint = funding) => orderReturn(ctx, terms, origin),
    };
}

describe("verified order returns", () => {
    it.each(["sell", "buy"] as const)("verifies the bound output of an unfilled %s order", async side => {
        const { funding, spend, read } = await setup(side);
        const credit = spend(funding);
        expect(await read()).toEqual({ txid: credit.txid, value: BigInt(funding.value), shares: funding.assets[0]?.amount ?? 0n });
    });

    it.each([
        { side: "sell", value: 830, qty: 2n },
        { side: "buy", value: 1330, qty: 1n },
    ] as const)("follows a partial $side fill before verifying the returned balance", async ({ side, value, qty }) => {
        const { funding, covenant, spend, read } = await setup(side);
        const remainder = spend(funding, { destination: covenant, value, qty });
        const credit = spend(remainder);
        expect(await read()).toEqual({ txid: credit.txid, value: BigInt(value), shares: qty });
    });

    it.each([
        { side: "sell", value: 829, qty: 2n },
        { side: "buy", value: 1329, qty: 1n },
        { side: "buy", value: 330, qty: 3n },
    ] as const)("rejects an inconsistent partial $side fill before a return", async ({ side, value, qty }) => {
        const { funding, covenant, spend, read } = await setup(side);
        spend(spend(funding, { destination: covenant, value, qty }));
        expect(await read()).toBeUndefined();
    });

    it("follows a batch renewal before the expired deposit returns", async () => {
        const { funding, spend, outputs, read } = await setup();
        const batch = txidOf(3);
        const renewed = { ...funding, txid: txidOf(4), vout: 5, commitmentTxIds: [batch], isPreconfirmed: false };
        funding.settledBy = batch;
        funding.isSpent = true;
        outputs.set(idOf(renewed), renewed);
        const credit = spend(renewed);
        expect(await read()).toEqual({ txid: credit.txid, value: 330n, shares: 3n });
    });

    it("does not choose between two indistinguishable renewal outputs", async () => {
        const { funding, spend, outputs, read } = await setup();
        const batch = txidOf(3);
        const first = { ...funding, txid: txidOf(4), vout: 5, commitmentTxIds: [batch], isPreconfirmed: false };
        const second = { ...first, vout: 6 };
        funding.settledBy = batch;
        funding.isSpent = true;
        outputs.set(idOf(first), first);
        outputs.set(idOf(second), second);
        spend(first);
        expect(await read().catch(() => undefined)).toBeUndefined();
    });

    it.each([
        { side: "sell", value: 1830, qty: 0n },
        { side: "buy", value: 330, qty: 3n },
    ] as const)("does not count the final fill of a $side order as a return", async ({ side, value, qty }) => {
        const { funding, spend, read } = await setup(side);
        spend(funding, { value, qty });
        expect(await read().catch(() => undefined)).toBeUndefined();
    });

    it("checks share quantity in the spend PSBT even when indexed balances agree", async () => {
        const { funding, spend, read } = await setup();
        const credit = spend(funding, { qty: 2n });
        credit.assets = funding.assets;
        expect(await read().catch(() => undefined)).toBeUndefined();
    });

    it("requires the returned output and a verifiable spend of the original order", async () => {
        const { funding, spend, read } = await setup();
        expect(await read()).toBeUndefined();
        spend(funding);
        expect(await read({ ...funding, vout: funding.vout + 1 }).catch(() => undefined)).toBeUndefined();
    });

    it.each(["recipient", "checkpoint input", "spend input", "indexed script", "indexed value", "indexed asset", "indexed quantity",
        "missing credit", "missing checkpoint", "missing spend"] as const)("rejects an incorrect or unavailable %s", async problem => {
        const { terms, funding, outputs, transactions, spend, read } = await setup();
        const credit = spend(funding, {
            destination: problem === "recipient" ? p2tr() : terms.makerScript,
            checkpointInput: problem === "checkpoint input" ? { ...funding, txid: txidOf(33) } : funding,
            boundToCheckpoint: problem !== "spend input",
        });
        if (problem === "indexed script") credit.script = hex.encode(p2tr());
        if (problem === "indexed value") credit.value++;
        if (problem === "indexed asset") credit.assets = [{ assetId: assetIdOf(txidOf(10), 1), amount: 3n }];
        if (problem === "indexed quantity") credit.assets = [{ assetId: terms.assetId, amount: 2n }];
        if (problem === "missing credit") outputs.delete(idOf(credit));
        if (problem === "missing checkpoint") transactions.delete(funding.spentBy!);
        if (problem === "missing spend") transactions.delete(credit.txid);
        expect(await read().catch(() => undefined)).toBeUndefined();
    });
});
