import { Extension, P2A, Transaction, asset, type VirtualCoin } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import type { Ctx } from "../../../src/core/actions.js";
import { assetIdOf } from "../../../src/core/assets.js";
import { manualReceipt } from "../../../src/core/manualReceipt.js";
import { resolvedVault } from "../../../src/core/market.js";
import { BINARY_VECTORS, redemptionPayout, type BinaryOutcome } from "../../../src/core/payout.js";
import { fundedMarket, offlineArk, p2tr, transfer } from "./offline.js";

type Coin = Pick<VirtualCoin, "txid" | "vout" | "script" | "value" | "assets" | "isSpent" | "settledBy" | "spentBy" | "arkTxId">;
type Fixture = {
    outcome?: BinaryOutcome;
    both?: boolean;
    losing?: boolean;
    wrongRecipient?: boolean;
    nonWalletInput?: boolean;
    amountError?: bigint;
    vaultError?: bigint;
    wrongTransfer?: boolean;
    retainShares?: boolean;
    dropUnrelated?: boolean;
    extraPayment?: boolean;
};

async function setup(options: Fixture = {}) {
    const { ark } = await offlineArk();
    const { terms } = fundedMarket(ark);
    const outcome = options.outcome ?? "yes";
    const wallet = p2tr();
    const vault = resolvedVault(ark, terms, outcome).pkScript;
    const { ctrl, yes, no } = terms.assets;
    const unrelated = assetIdOf("aa".repeat(32), 0);
    const files = new Map<string, string>();
    const coins: Coin[] = [];
    const claim = new Transaction({ version: 3 });

    const put = (t: Transaction) => files.set(t.id, base64.encode(t.toPSBT()));
    function input(script: Uint8Array, value: bigint, assets: Coin["assets"]) {
        const original = new Uint8Array(32).fill(coins.length + 1);
        const checkpoint = new Transaction({ version: 3 });
        checkpoint.addInput({ txid: original, index: 1, witnessUtxo: { script, amount: value } });
        checkpoint.addOutput({ script: p2tr(), amount: value });
        checkpoint.addOutput(P2A);
        put(checkpoint);
        claim.addInput({ txid: hex.decode(checkpoint.id), index: 0 });
        coins.push({ txid: hex.encode(original), vout: 1, script: hex.encode(script), value: Number(value), assets,
            isSpent: true, spentBy: checkpoint.id });
    }

    const first = options.losing ? no : yes;
    input(vault, 8000n, [{ assetId: ctrl, amount: 1n }]);
    input(options.nonWalletInput ? p2tr() : wallet, 330n, [{ assetId: first, amount: 1n }, { assetId: unrelated, amount: 7n }]);
    if (options.both) input(wallet, 340n, [{ assetId: no, amount: 2n }]);
    const yesCount = options.losing ? 0n : 1n;
    const noCount = (options.losing ? 1n : 0n) + (options.both ? 2n : 0n);
    const payout = redemptionPayout([yesCount, noCount], BINARY_VECTORS[outcome], terms.unitSats);
    const principal = options.both ? 670n : 330n;
    const dest = options.wrongRecipient ? p2tr() : wallet;
    const amount = principal + payout + (options.amountError ?? 0n);
    const remaining = 8000n - payout + (options.vaultError ?? 0n);
    claim.addOutput({ script: vault, amount: remaining });
    claim.addOutput({ script: dest, amount });
    if (options.extraPayment) claim.addOutput({ script: p2tr(), amount: 330n });
    const paidAssets = options.dropUnrelated ? [] : [{ assetId: unrelated, amount: 7n }];
    if (options.retainShares) paidAssets.push({ assetId: first, amount: 1n });
    const groups = [
        transfer(ctrl, [[0, 1n]], [[0, 1n]]),
        transfer(unrelated, [[1, 7n]], options.dropUnrelated ? [] : [[1, options.wrongTransfer ? 6n : 7n]]),
        transfer(first, [[1, 1n]], options.retainShares ? [[1, 1n]] : []),
        ...(options.both ? [transfer(no, [[2, 2n]], [])] : []),
    ];
    claim.addOutput(Extension.create([asset.Packet.create(groups)]).txOut());
    claim.addOutput(P2A);
    put(claim);
    const txid = claim.id;
    for (const coin of coins) coin.arkTxId = txid;
    const outputs: Coin[] = [
        { txid, vout: 0, script: hex.encode(vault), value: Number(remaining), assets: [{ assetId: ctrl, amount: 1n }] },
        { txid, vout: 1, script: hex.encode(dest), value: Number(amount), assets: paidAssets },
    ];
    const indexer = {
        getVirtualTxs: async (ids: string[]) => ({ txs: ids.flatMap(id => files.get(id) ?? []).reverse() }),
        getVtxos: async (q: { outpoints: { txid: string; vout: number }[] }) => ({
            vtxos: [...coins, ...outputs].filter(c => q.outpoints.some(o => o.txid === c.txid && o.vout === c.vout)).reverse(),
        }),
    } as unknown as Ctx["indexer"];
    return { read: () => manualReceipt({ ark, indexer }, terms, outcome, hex.encode(wallet), txid), txid, files, coins, outputs };
}

describe("manual redemption receipt", () => {
    it.each([
        [{}, 1n, 0n, 1000n],
        [{ outcome: "invalid" as const, both: true }, 1n, 2n, 1500n],
        [{ losing: true }, 0n, 1n, 0n],
        [{ outcome: "no" as const, losing: true }, 0n, 1n, 1000n],
    ] as const)("reconstructs the exact payout from indexed spends", async (options, yes, no, payout) => {
        const { read, txid, outputs } = await setup(options);
        outputs[1]!.isSpent = true;
        await expect(read()).resolves.toEqual({ txid, yes, no, payout });
    });

    it("waits for the final wallet output and all checkpoints to be indexed", async () => {
        const { read, txid, files, coins, outputs } = await setup({ both: true });
        const paid = outputs.pop()!;
        const checkpoint = coins[1]!.spentBy!;
        const saved = files.get(checkpoint)!;
        files.delete(checkpoint);
        await expect(read()).resolves.toBeUndefined();
        outputs.push(paid);
        await expect(read()).resolves.toBeUndefined();
        files.set(checkpoint, saved);
        await expect(read()).resolves.toEqual({ txid, yes: 1n, no: 2n, payout: 1000n });
    });

    it.each([
        [{ wrongRecipient: true }, "different wallet"],
        [{ nonWalletInput: true }, "do not belong to this wallet"],
        [{ amountError: -1n }, "does not match the market payout"],
        [{ vaultError: 1n }, "does not match the market payout"],
        [{ wrongTransfer: true }, "do not match the transfer packet"],
        [{ retainShares: true }, "must burn both share balances"],
        [{ dropUnrelated: true }, "preserve other assets"],
        [{ extraPayment: true }, "transaction shape"],
    ] as const)("rejects an inconsistent transaction %o", async (options, message) => {
        const { read } = await setup(options);
        await expect(read()).rejects.toThrow(message);
    });

    it("requires the original output to have been spent by this exact transaction", async () => {
        const { read, coins } = await setup();
        const original = coins[1]!;
        original.isSpent = false;
        await expect(read()).resolves.toBeUndefined();
        original.isSpent = true;
        original.arkTxId = "dc".repeat(32);
        await expect(read()).rejects.toThrow("not spent by this claim");
    });

    it("rejects indexed wallet credit that differs from the signed transaction", async () => {
        const { read, outputs } = await setup();
        outputs[1]!.value++;
        await expect(read()).rejects.toThrow("Indexed output does not match");
    });
});
