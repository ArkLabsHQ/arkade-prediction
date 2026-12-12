import { describe, expect, it } from "vitest";
import { SingleKey } from "@arkade-os/sdk";
import { marketContracts } from "../../../src/core/market.js";
import { renewCovenantVtxos } from "../../../src/core/renewal.js";
import { BASE, SEED, UNIT, fundedMarket, offlineArk } from "./offline.js";

describe("renewal deadline", () => {
    it("abandons a renewal whose batch never starts once the deadline passes", async () => {
        const { ark } = await offlineArk();
        const { vaultTxid, terms, indexer } = fundedMarket(ark);
        let registered = false;
        let streamOpened = false;
        let deleted = false;
        const methods = {
            registerIntent: async () => ((registered = true), "intent-1"),
            deleteIntent: async () => { deleted = true; },
            confirmRegistration: async () => {},
            submitTreeNonces: async () => {},
            submitTreeSignatures: async () => {},
            submitSignedForfeitTxs: async () => {},
            getEventStream: () => (async function* () {
                streamOpened = true;
                await new Promise(() => {});
            })(),
        };
        Object.assign(ark.arkProvider, methods);
        const target = {
            coin: { txid: vaultTxid, vout: 0, value: Number(BASE + SEED * UNIT), assets: [{ assetId: terms.assets.ctrl, amount: 1n }] },
            contract: marketContracts(ark, terms).vault,
        };

        Object.assign(ark, { indexer: {
            ...indexer,
            getVtxos: async () => ({ vtxos: [{ ...target.coin, script: Buffer.from(target.contract.pkScript).toString("hex"),
                status: { confirmed: true }, virtualStatus: { state: "settled" }, createdAt: new Date(), isSpent: false, isSwept: false }] }),
        } });
        const started = Date.now();
        await expect(renewCovenantVtxos(ark, [target], SingleKey.fromRandomBytes().signerSession(), { signal: AbortSignal.timeout(300) }))
            .rejects.toThrow(/aborted/);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(registered && streamOpened && deleted).toBe(true);
    });
});
