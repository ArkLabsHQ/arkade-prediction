import { Transaction, type VirtualCoin } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { traceRenewals } from "../../packages/executor/src/history.js";
import type { Ctx } from "./actions.js";
import { packetOf } from "./audit.js";
import { buyCloses, fillAllowed, offerContract, type OfferTerms } from "./offers.js";

type Outpoint = { txid: string; vout: number };

function shares(coin: VirtualCoin, id: string) {
    if (!coin.assets?.length) return 0n;
    if (coin.assets.length !== 1 || coin.assets[0]?.assetId !== id || coin.assets[0].amount <= 0n) {
        throw new Error("Unexpected assets on this order.");
    }
    return coin.assets[0].amount;
}

function spends(tx: Transaction, i: number, prev: Outpoint) {
    if (i >= tx.inputsLength) return false;
    const input = tx.getInput(i);
    return input.txid && hex.encode(input.txid) === prev.txid && input.index === prev.vout;
}

// A fill can change the input position. The covenant binds its continuation or return to that same output index.
async function destination(indexer: Ctx["indexer"], coin: VirtualCoin, id: string) {
    const { arkTxId: txid, spentBy } = coin;
    if (!coin.isSpent || !txid || !spentBy || coin.settledBy) return;
    const { txs } = await indexer.getVirtualTxs([txid, spentBy]);
    const decoded = txs.map(p => Transaction.fromPSBT(base64.decode(p)));
    const spend = decoded.find(tx => tx.id === txid);
    const checkpoint = decoded.find(tx => tx.id === spentBy);
    if (!spend || !checkpoint || !spends(checkpoint, 0, coin)) return;
    const inputs = Array.from({ length: spend.inputsLength }, (_, i) => i)
        .filter(i => spends(spend, i, { txid: spentBy, vout: 0 }));
    const vout = inputs[0];
    if (inputs.length !== 1 || vout === undefined || vout >= spend.outputsLength) return;
    const output = spend.getOutput(vout);
    const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid, vout }] });
    const exact = vtxos.filter(v => v.txid === txid && v.vout === vout);
    const next = exact[0];
    if (exact.length !== 1 || !next || !output.script || hex.encode(output.script) !== next.script || output.amount !== BigInt(next.value)) return;
    const units = shares(next, id);
    const assets = packetOf(spend)?.groups.flatMap(g => g.outputs.filter(o => o.vout === vout)
        .map(o => ({ assetId: g.assetId?.toString(), amount: o.amount }))) ?? [];
    if (units === 0n ? assets.length !== 0 : assets.length !== 1 || assets[0]?.assetId !== id || assets[0].amount !== units) return;
    return next;
}

export async function orderReturn(ctx: Pick<Ctx, "ark" | "indexer">, terms: OfferTerms, funding: Outpoint) {
    const script = hex.encode(offerContract(ctx.ark, terms).pkScript);
    const { vtxos } = await ctx.indexer.getVtxos({ scripts: [script] });
    let cursor = funding;
    let continuation: VirtualCoin | undefined;
    const seen = new Set<string>();
    for (let hop = 0; hop < vtxos.length; hop++) {
        const coin = traceRenewals(vtxos, { txid: cursor.txid, vout: cursor.vout, script })?.coin;
        if (!coin || seen.has(coin.txid + ":" + coin.vout)) return;
        seen.add(coin.txid + ":" + coin.vout);
        const amount = shares(coin, terms.assetId);
        if (continuation && (continuation.value !== coin.value || shares(continuation, terms.assetId) !== amount)) return;
        const next = await destination(ctx.indexer, coin, terms.assetId);
        if (!next) return;
        const units = shares(next, terms.assetId);
        if (next.script === script) {
            const delta = terms.side === "sell" ? amount - units : units - amount;
            const value = BigInt(coin.value);
            if (!fillAllowed(terms, { value, units: amount }, delta)) return;
            const cost = delta * terms.priceSats;
            if (terms.side === "sell" ? !units || BigInt(next.value) < value + cost
                : buyCloses(terms, value - cost - terms.reserveSats) || BigInt(next.value) < value - cost) return;
            continuation = next;
            cursor = next;
            continue;
        }
        if (next.script !== hex.encode(terms.makerScript) || next.value !== coin.value || units !== amount) return;
        return { txid: next.txid, value: BigInt(next.value), shares: units };
    }
}
