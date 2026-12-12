import type { VirtualCoin } from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import { reconcileFill } from "../../../src/core/confirmation.js";

const input = { txid: "a".repeat(64), vout: 2 };
const ours = "b".repeat(64);
const other = "c".repeat(64);
type Index = Parameters<typeof reconcileFill>[0];

function check(...rows: Partial<VirtualCoin>[]) {
    const indexer = { async getVtxos() { return { vtxos: rows }; } } as Index;
    return reconcileFill(indexer, ours, [input]);
}

describe("reconciling an interrupted purchase", () => {
    it("confirms only an exact indexed output, even after it has moved", async () => {
        expect(await check({ txid: ours, vout: 0, isSpent: true })).toBe("confirmed");
        expect(await check({ txid: ours, vout: 1 })).toBe("uncertain");
    });

    it("permits replanning only after a distinct spend or renewal of the original input", async () => {
        expect(await check({ ...input, isSpent: true, arkTxId: other })).toBe("conflict");
        expect(await check({ ...input, isSpent: true, settledBy: other })).toBe("conflict");
        expect(await check({ ...input, vout: 1, isSpent: true, settledBy: other })).toBe("uncertain");
    });

    it("keeps the original order pending when the index is incomplete or already shows our spend", async () => {
        expect(await check()).toBe("uncertain");
        expect(await check({ ...input, isSpent: true })).toBe("uncertain");
        expect(await check({ ...input, isSpent: true, arkTxId: ours })).toBe("uncertain");
    });
});
