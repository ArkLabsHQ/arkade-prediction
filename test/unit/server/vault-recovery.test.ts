import { randomBytes } from "@noble/hashes/utils.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { identifyFundedVault, type AuditSource } from "../../../src/core/audit.js";
import { oracleSlots, type ArkadeClient, type VaultVersion } from "../../../src/core/market.js";
import { one, openDb, run, type Db } from "../../../src/server/db.js";
import { identifyFundedVaults } from "../../../src/server/recovery.js";
import { termsToJson } from "../../../src/shared/api.js";
import { BASE, UNIT, fundedMarket, offlineArk, p2tr, type Funding } from "../core/offline.js";
import { insertMarket } from "./harness.js";

let ark: ArkadeClient;
let db: Db;
beforeAll(async () => { ({ ark } = await offlineArk()); });
beforeEach(() => { db = openDb(":memory:"); });
afterEach(() => db.close());

function sample(vaultVersion: VaultVersion, overrides: Funding = {}) {
    return fundedMarket(ark, {
        terms: (assets) => ({
            vaultVersion, assets, unitSats: UNIT, capSats: BASE + 100n * UNIT,
            oracleKeys: oracleSlots([randomBytes(32)], 1), oracleThreshold: 1, binding: randomBytes(32),
            closeAt: 1_900_000_000n, timeoutAt: 1_902_592_000n, exitDelaySeconds: 512n,
        }),
        ...overrides,
    });
}

function persist(id: string, f: ReturnType<typeof sample>, versioned = false) {
    insertMarket(db, { id, terms: null });
    const saved = { ...termsToJson(f.terms), archivalNote: "keep me" };
    if (!versioned) delete saved.vaultVersion;
    run(db, "UPDATE markets SET terms = ?, genesis_txid = ?, vault_txid = ? WHERE id = ?",
        JSON.stringify(saved), f.genesisTxid, f.vaultTxid, id);
    return saved;
}

const row = (id: string) => one<{ terms: string; updated_at: string }>(db, "SELECT terms, updated_at FROM markets WHERE id = ?", id)!;

function source(...fixtures: ReturnType<typeof sample>[]): AuditSource {
    return {
        ark,
        indexer: {
            getVirtualTxs: vi.fn(async (ids) => ({
                txs: (await Promise.all(fixtures.map((f) => f.indexer.getVirtualTxs(ids)))).flatMap((res) => res.txs),
            })),
            getVtxos: async (q) => ({
                vtxos: (await Promise.all(fixtures.map((f) => f.indexer.getVtxos(q)))).flatMap((res) => res.vtxos),
            }),
        },
    };
}

describe("funded vault recovery", () => {
    it("identifies both pre-versioned builds and leaves every other saved field intact", async () => {
        const v1 = sample(1), v2 = sample(2), v3 = sample(3);
        const formerV1 = persist("oldest", v1);
        const formerV2 = persist("older", v2);
        persist("current", v3, true);
        insertMarket(db, { id: "retired", status: "failed", terms: null });
        run(db, "UPDATE markets SET terms = ? WHERE id = 'retired'", JSON.stringify({ oracleKey: "retired" }));
        const current = row("current");
        const retired = row("retired");
        const v1UpdatedAt = row("oldest").updated_at;
        const net = source(v1, v2);

        expect(await identifyFundedVaults(db, net)).toBe(2);
        expect(JSON.parse(row("oldest").terms)).toEqual({ ...formerV1, vaultVersion: 1 });
        expect(JSON.parse(row("older").terms)).toEqual({ ...formerV2, vaultVersion: 2 });
        expect(row("oldest").updated_at).toBe(v1UpdatedAt);
        expect(row("current")).toEqual(current);
        expect(row("retired")).toEqual(retired);
        const reads = vi.mocked(net.indexer.getVirtualTxs).mock.calls.length;
        expect(await identifyFundedVaults(db, net)).toBe(0);
        expect(vi.mocked(net.indexer.getVirtualTxs).mock.calls).toHaveLength(reads);
    });

    it("makes no changes when one saved vault has an unmatched or missing funding output", async () => {
        const valid = sample(1), unmatched = sample(2, { vaultScript: p2tr });
        persist("a-valid", valid);
        persist("b-unmatched", unmatched);
        const original = row("a-valid");

        await expect(identifyFundedVaults(db, source(valid, unmatched))).rejects.toThrow("funded CTRL output matches no vault candidate");
        await expect(identifyFundedVaults(db, source(valid))).rejects.toThrow("is not known to the indexer");
        expect(row("a-valid")).toEqual(original);
        expect(JSON.parse(row("b-unmatched").terms)).not.toHaveProperty("vaultVersion");
    });

    it("rolls back when a concurrent writer changes a row after the read", async () => {
        const first = sample(1), second = sample(2);
        persist("a", first);
        persist("b", second);
        const net = source(first, second);
        const getVirtualTxs = net.indexer.getVirtualTxs;
        net.indexer.getVirtualTxs = async (ids) => {
            if (ids.includes(second.vaultTxid)) {
                run(db, "UPDATE markets SET terms = json_set(terms, '$.archivalNote', 'updated') WHERE id = 'b'");
            }
            return getVirtualTxs(ids);
        };
        await expect(identifyFundedVaults(db, net)).rejects.toThrow("market b changed during vault version recovery");
        expect(JSON.parse(row("a").terms)).not.toHaveProperty("vaultVersion");
        expect(JSON.parse(row("b").terms)).toMatchObject({ archivalNote: "updated" });
        expect(JSON.parse(row("b").terms)).not.toHaveProperty("vaultVersion");
    });

    it("returns an exact activation candidate and rejects ambiguous matches", async () => {
        const f = sample(1);
        const v1 = { ...f.terms, vaultVersion: 1 as const };
        const v2 = { ...f.terms, vaultVersion: 2 as const };
        const v3 = { ...f.terms, vaultVersion: 3 as const };
        const net = source(f);
        await expect(identifyFundedVault(net, f.genesisTxid, f.vaultTxid, [v3, v2, v1])).resolves.toBe(v1);
        await expect(identifyFundedVault(net, f.genesisTxid, f.vaultTxid, [v1, v1])).rejects.toThrow("matches multiple vault candidates");
    });
});
