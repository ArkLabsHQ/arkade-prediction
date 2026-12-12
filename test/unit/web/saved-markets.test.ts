import { describe, expect, it } from "vitest";
import { savedIds, savedPrefix } from "../../../src/web/SavedMarkets.js";

const deployment = { network: "regtest", deploymentId: "demo" };
const prefix = savedPrefix(deployment);
const id = "ad".repeat(16);
const other = "01".repeat(16);

function saved(...keys: (string | null)[]) {
    return savedIds({ length: keys.length, key: i => keys[i] ?? null }, prefix);
}

describe("saved markets", () => {
    it("keeps local saves separate across networks and deployments", () => {
        expect(saved(
            savedPrefix({ ...deployment, network: "signet" }) + id,
            savedPrefix({ ...deployment, deploymentId: "demo.second" }) + other,
            prefix + id, "apm.race." + other, "apm.keystore.v1",
        )).toEqual(new Set([id]));
    });

    it("skips missing or malformed keys and preserves distinct rounds", () => {
        expect(saved(null, prefix, prefix + id + "/extra", prefix + "../" + id, prefix + "x".repeat(32),
            prefix + id, prefix + other, prefix + id)).toEqual(new Set([id, other]));
    });
});
