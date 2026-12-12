import { asset, type Transaction } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { describe, expect, it, vi } from "vitest";
import { assetIdOf } from "../../../src/core/assets.js";
import type { AuditSource } from "../../../src/core/audit.js";
import { verifyDraftIssuance } from "../../../src/core/creationAudit.js";
import { genesisPacket } from "../../../src/core/market.js";
import { fresh, p2tr, transfer, txWith } from "./offline.js";

const marketId = "ab".repeat(16);
const existing = assetIdOf("cd".repeat(32), 0);
const groups = (id = marketId, vout = 0, sets = 1n) => genesisPacket(id, vout, sets).groups;

function proof(tx: Transaction, ownerScript: string, value = 330) {
    const assets = { ctrl: assetIdOf(tx.id, 0), yes: assetIdOf(tx.id, 1), no: assetIdOf(tx.id, 2) };
    const coin = {
        txid: tx.id, vout: 0, script: ownerScript, value, isSpent: true,
        assets: Object.values(assets).map(assetId => ({ assetId, amount: 1n })),
    };
    const getVirtualTxs = vi.fn(async () => ({ txs: [base64.encode(tx.toPSBT())] }));
    const getVtxos = vi.fn(async () => ({ vtxos: [coin] }));
    const indexer = { getVirtualTxs, getVtxos } as unknown as AuditSource["indexer"];
    const verify = (script = ownerScript) => verifyDraftIssuance(indexer, tx.id, marketId, script);
    return { assets, coin, getVtxos, getVirtualTxs, verify };
}

function issuance(packet = groups(), amount = 330n) {
    const owner = p2tr();
    const tx = txWith([{ script: owner, amount }], packet);
    return { owner, tx, ...proof(tx, hex.encode(owner), Number(amount)) };
}

describe("saved share issuance", () => {
    it("verifies the exact indexed output, including after a later vault spend", async () => {
        const { tx, verify, assets, getVtxos, getVirtualTxs } = issuance();
        await expect(verify()).resolves.toEqual(assets);
        expect(getVirtualTxs).toHaveBeenCalledWith([tx.id]);
        expect(getVtxos).toHaveBeenCalledWith({ outpoints: [{ txid: tx.id, vout: 0 }] });
    });

    it("preserves unrelated assets moved to the creator output with the issued shares", async () => {
        const { verify, assets, coin } = issuance([...groups(), transfer(existing, [[0, 7n]], [[0, 7n]])], 2_000n);
        coin.assets.push({ assetId: existing, amount: 7n });
        await expect(verify()).resolves.toEqual(assets);
    });

    it("requires the exact market metadata, seed quantity, destinations, and controls", async () => {
        for (const packet of [groups("another"), groups(marketId, 0, 2n), groups(marketId, 1), [groups()[0]!, fresh(1n, null), groups()[2]!]]) {
            await expect(issuance(packet).verify()).rejects.toMatchObject({ code: "issuance-assets" });
        }
    });

    it("requires the creator's script and at least the carrier amount in the transaction", async () => {
        await expect(issuance().verify(hex.encode(p2tr()))).rejects.toMatchObject({ code: "issuance-output" });
        await expect(issuance().verify("0014" + "00".repeat(20))).rejects.toMatchObject({ code: "issuance-identity" });
        await expect(issuance(groups(), 329n).verify()).rejects.toMatchObject({ code: "issuance-output" });
    });

    it("allows extra groups only for transfers that preserve input amounts at the creator output", async () => {
        const extra = [
            fresh(1n, null),
            transfer(existing, [[0, 2n]], [[0, 1n]]),
            transfer(existing, [[0, 1n]], [[1, 1n]]),
            transfer(existing, [[1, 1n]], [[0, 1n]]),
            asset.AssetGroup.create(asset.AssetId.fromString(existing), null,
                [asset.AssetInput.createProof("ef".repeat(32), 0, 1n)], [asset.AssetOutput.create(0, 1n)], []),
        ];
        for (const group of extra) {
            await expect(issuance([...groups(), group]).verify()).rejects.toMatchObject({ code: "issuance-transfer" });
        }
    });

    it("requires a matching transaction and output before treating the issuance as finalized", async () => {
        const { verify, coin, getVtxos, getVirtualTxs } = issuance();
        getVirtualTxs.mockResolvedValueOnce({ txs: [] });
        await expect(verify()).rejects.toMatchObject({ code: "tx-not-found" });
        const other = issuance();
        getVirtualTxs.mockResolvedValueOnce({ txs: [base64.encode(other.tx.toPSBT())] });
        await expect(verify()).rejects.toMatchObject({ code: "tx-not-found" });
        getVtxos.mockResolvedValueOnce({ vtxos: [] }).mockResolvedValueOnce({ vtxos: [{ ...coin, vout: 1 }] });
        await expect(verify()).rejects.toMatchObject({ code: "tx-not-found" });
        await expect(verify()).rejects.toMatchObject({ code: "tx-not-found" });
    });

    it("requires the indexed script, carrier value and amounts to agree with the transaction", async () => {
        const { verify, coin, getVtxos } = issuance();
        for (const vtxos of [
            [coin, coin],
            [{ ...coin, script: hex.encode(p2tr()) }],
            [{ ...coin, value: 331 }],
            [{ ...coin, assets: coin.assets.slice(0, 2) }],
            [{ ...coin, assets: [coin.assets[0]!, coin.assets[0]!, coin.assets[1]!] }],
            [{ ...coin, assets: coin.assets.map(a => ({ ...a, amount: 2n })) }],
        ]) {
            getVtxos.mockResolvedValueOnce({ vtxos });
            await expect(verify()).rejects.toMatchObject({ code: "issuance-index" });
        }
    });
});
