import type { VirtualCoin } from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import { traceRenewals } from "../../packages/executor/src/index.js";

const id = (byte: string) => byte.repeat(32);
const script = `5120${id("90")}`;
const batchA = id("ba");
const batchB = id("bb");
const balances = [{ assetId: `${id("ca")}0000`, amount: 1n }, { assetId: `${id("cb")}0000`, amount: 2n }];

function coin(byte: string, extra: Partial<VirtualCoin> = {}): VirtualCoin {
    return {
        txid: id(byte), vout: 1, script, value: 330, assets: balances,
        status: { confirmed: true }, createdAt: new Date(0), isUnrolled: false, isPreconfirmed: false, ...extra,
    };
}

describe("traceRenewals", () => {
    it("returns the exact original outpoint when there was no batch renewal", () => {
        const origin = coin("01");
        const history = [coin("01", { vout: 0 }), coin("01", { script: `5120${id("91")}` }), origin];

        expect(traceRenewals(history, origin)).toEqual({ coin: origin, commitments: [] });
    });

    it("follows one batch and compares the full asset balances independently of their order", () => {
        const origin = coin("01", { isPreconfirmed: true, isSpent: true, settledBy: batchA });
        const renewed = coin("02", { commitmentTxIds: [batchA], assets: balances.slice().reverse() });

        expect(traceRenewals([renewed, origin], origin)).toEqual({ coin: renewed, commitments: [batchA] });
    });

    it("follows two batches and returns the final spent row with its claim transaction fields", () => {
        const origin = coin("01", { settledBy: batchA });
        const intermediate = coin("02", { commitmentTxIds: [batchA], settledBy: batchB });
        const final = coin("03", { commitmentTxIds: [batchB], isSpent: true, arkTxId: id("04"), spentBy: id("05") });

        expect(traceRenewals([final, origin, intermediate], origin)).toEqual({ coin: final, commitments: [batchA, batchB] });
    });

    it("reports pending history when the origin or a replacement has yet to be indexed", () => {
        const origin = coin("01", { settledBy: batchA });
        const intermediate = coin("02", { commitmentTxIds: [batchA], settledBy: batchB });

        expect(traceRenewals([intermediate], origin)).toBeUndefined();
        expect(traceRenewals([origin], origin)).toBeUndefined();
        expect(traceRenewals([origin, intermediate], origin)).toBeUndefined();
    });

    it("ignores candidates from the wrong script, balance or batch and transactions that depend on the batch", () => {
        const origin = coin("01", { settledBy: batchA });
        const decoys = [
            coin("10", { commitmentTxIds: [batchA], script: `5120${id("91")}` }),
            coin("11", { commitmentTxIds: [batchA], value: 331 }),
            coin("12", { commitmentTxIds: [batchA], assets: [{ ...balances[0]!, amount: 3n }] }),
            coin("13", { commitmentTxIds: [batchA], assets: [...balances, { assetId: `${id("cc")}0000`, amount: 1n }] }),
            coin("14", { commitmentTxIds: [batchA], isPreconfirmed: true }),
            coin("15", { commitmentTxIds: [batchA], isPreconfirmed: undefined }),
            coin("16", { commitmentTxIds: [batchB] }),
            coin("17", { commitmentTxIds: [batchA, batchB] }),
        ];
        const renewed = coin("02", { commitmentTxIds: [batchA] });

        expect(traceRenewals([origin, ...decoys], origin)).toBeUndefined();
        expect(traceRenewals([origin, ...decoys, renewed], origin)).toEqual({ coin: renewed, commitments: [batchA] });
    });

    it("rejects two identical predecessors entering one batch even when only one replacement is indexed", () => {
        const origin = coin("01", { settledBy: batchA });
        const other = coin("02", { settledBy: batchA });
        const renewed = coin("03", { commitmentTxIds: [batchA] });

        expect(() => traceRenewals([origin, other, renewed], origin)).toThrow(/ambiguous/i);
    });

    it("rejects two identical successors in a batch rather than choosing an outpoint by order", () => {
        const origin = coin("01", { settledBy: batchA });
        const left = coin("02", { vout: 0, commitmentTxIds: [batchA] });
        const right = coin("02", { vout: 1, commitmentTxIds: [batchA] });

        expect(() => traceRenewals([origin, left, right], origin)).toThrow(/ambiguous/i);
    });

    it("rejects a cycle instead of following the same commitment repeatedly", () => {
        const origin = coin("01", { commitmentTxIds: [batchB], settledBy: batchA });
        const renewed = coin("02", { commitmentTxIds: [batchA], settledBy: batchB });

        expect(() => traceRenewals([origin, renewed], origin)).toThrow(/circular|cycle/i);
    });
});
