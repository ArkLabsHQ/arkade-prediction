import { Transaction } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import type { Ctx } from "../../../src/core/actions.js";
import { claimBoxContract, claimBoxReceipts } from "../../../src/core/claimBox.js";
import { resolvedVault } from "../../../src/core/market.js";
import type { BinaryOutcome } from "../../../src/core/payout.js";
import { fundedMarket, offlineArk, p2tr } from "./offline.js";

async function setup(outcome: BinaryOutcome = "yes") {
    const { ark } = await offlineArk();
    const { terms } = fundedMarket(ark);
    const owner = { owner: p2tr().slice(2), ownerScript: p2tr() };
    const box = claimBoxContract(ark, terms, owner).pkScript;
    const vault = resolvedVault(ark, terms, outcome).pkScript;
    const txs = new Map<string, string>();
    const history: object[] = [];
    const outputs = new Map<string, object[]>();
    const indexer = {
        getVirtualTxs: async (ids: string[]) => ({ txs: ids.flatMap(id => txs.get(id) ?? []) }),
        getVtxos: async (q: { outpoints?: { txid: string }[] }) => ({
            vtxos: q.outpoints ? outputs.get(q.outpoints[0]!.txid) ?? [] : history,
        }),
    } as unknown as Ctx["indexer"];

    function add(payout: bigint, yes: bigint, no: bigint, destination = owner.ownerScript) {
        const input = { txid: new Uint8Array(32).fill(history.length + 1), index: 1 };
        const checkpoint = new Transaction();
        checkpoint.addInput(input);
        checkpoint.addOutput({ script: box, amount: 330n });
        const claim = new Transaction();
        claim.addInput({ txid: new Uint8Array(32).fill(98), index: 0 });
        claim.addInput({ txid: hex.decode(checkpoint.id), index: 0 });
        claim.addOutput({ script: vault, amount: 1330n });
        claim.addOutput({ script: destination, amount: 330n + payout });
        for (const tx of [checkpoint, claim]) txs.set(tx.id, base64.encode(tx.toPSBT()));
        const txid = claim.id;
        const paid = { txid, vout: 1, script: hex.encode(destination), value: Number(330n + payout) };
        outputs.set(txid, [
            { txid, vout: 0, script: hex.encode(vault), value: 1330, assets: [{ assetId: terms.assets.ctrl, amount: 1n }] },
            paid,
        ]);
        const coin = {
            txid: hex.encode(input.txid), vout: input.index, value: 330, script: hex.encode(box),
            isSpent: true, spentBy: checkpoint.id, arkTxId: txid,
            assets: [{ assetId: terms.assets.yes, amount: yes }, { assetId: terms.assets.no, amount: no }].filter(a => a.amount > 0n),
        };
        history.push(coin);
        return { coin, paid, txid };
    }
    return { add, txs, history, read: () => claimBoxReceipts({ ark, indexer }, terms, outcome, owner) };
}

describe("automatic payout history", () => {
    it("counts each owner payment once, keeping a deposit-only return separate from winnings", async () => {
        const { add, history, read } = await setup();
        const win = add(1000n, 1n, 0n);
        const loss = add(0n, 0n, 2n);
        history.push(win.coin, { ...win.coin, vout: 2, settledBy: "3".repeat(64) }, { ...loss.coin, vout: 3, isSpent: false });
        expect(await read()).toEqual({ incomplete: 0, receipts: [
            { txid: win.txid, payout: 1000n, deposit: 330n, yes: 1n, no: 0n },
            { txid: loss.txid, payout: 0n, deposit: 330n, yes: 0n, no: 2n },
        ] });
    });
    it("checks a split settlement against both sides of a deposit", async () => {
        const { add, read } = await setup("invalid");
        const { txid } = add(1500n, 1n, 2n);
        expect(await read()).toEqual({ incomplete: 0, receipts: [{ txid, payout: 1500n, deposit: 330n, yes: 1n, no: 2n }] });
    });
    it("keeps good receipts when other payments cannot be established", async () => {
        const { add, txs, read } = await setup();
        const verified = add(1000n, 1n, 0n);
        add(1000n, 1n, 0n, p2tr());
        add(999n, 1n, 0n);
        add(1000n, 1n, 0n).paid.value++;
        add(1000n, 1n, 0n).coin.vout++;
        txs.delete(add(1000n, 1n, 0n).coin.spentBy);
        expect(await read()).toEqual({ incomplete: 5, receipts: [
            { txid: verified.txid, payout: 1000n, deposit: 330n, yes: 1n, no: 0n },
        ] });
    });
});
