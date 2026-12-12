import { describe, expect, it } from "vitest";
import type { WalletCoin } from "../../../src/core/actions.js";
import { assetIdOf } from "../../../src/core/assets.js";
import { claimBoxContract, planClaimDeposit } from "../../../src/core/claimBox.js";
import { fundedMarket, offlineArk, p2tr } from "./offline.js";

function coin(id: number, value: number, assets: WalletCoin["assets"] = []): WalletCoin {
    return {
        txid: id.toString(16).padStart(64, "0"), vout: 0, value, assets,
        tapTree: new Uint8Array(), forfeitTapLeafScript: {} as never,
    };
}

async function setup() {
    const { ark } = await offlineArk();
    const { terms } = fundedMarket(ark);
    const v3 = { ...terms, vaultVersion: 3 as const };
    const owner = { owner: p2tr().slice(2), ownerScript: p2tr() };
    const box = claimBoxContract(ark, v3, owner).pkScript;
    const other = assetIdOf("a".repeat(64), 1);
    const share = (side: "yes" | "no", amount: bigint) => ({ assetId: v3.assets[side], amount });
    const plan = (coins: WalletCoin[], expected: { yes: bigint; no: bigint }, t = v3) =>
        planClaimDeposit(ark, t, owner, coins, expected);
    return { ark, v3, owner, box, other, share, plan };
}

describe("claim box deposits", () => {
    it("deposits both sides and returns all unrelated assets and excess sats to the wallet", async () => {
        const { owner, box, other, share, plan } = await setup();
        const yes = coin(1, 330, [share("yes", 2n), { assetId: other, amount: 4n }]);
        const mixed = coin(2, 510, [share("yes", 1n), share("no", 5n), { assetId: other, amount: 3n }]);
        const untouched = coin(3, 4000, [{ assetId: other, amount: 99n }]);
        expect(plan([yes, untouched, mixed], { yes: 3n, no: 5n })).toEqual({
            inputs: [{ kind: "wallet", coin: yes }, { kind: "wallet", coin: mixed }],
            outputs: [
                { script: box, amount: 330n, assets: [share("yes", 3n), share("no", 5n)] },
                { script: owner.ownerScript, amount: 510n, assets: [{ assetId: other, amount: 7n }] },
            ],
        });
    });

    it("uses a single 330-sat input when its only asset is heading to the box", async () => {
        const { box, share, plan } = await setup();
        const input = coin(1, 330, [share("no", 4n)]);
        expect(plan([coin(2, 2000), input], { yes: 0n, no: 4n })).toEqual({
            inputs: [{ kind: "wallet", coin: input }],
            outputs: [{ script: box, amount: 330n, assets: [share("no", 4n)] }],
        });
    });

    it("adds a plain input when wallet change would otherwise fall below 330 sats", async () => {
        const { owner, box, other, share, plan } = await setup();
        const input = coin(1, 500, [share("yes", 2n)]);
        const plain = coin(2, 330);
        const unrelated = coin(3, 4000, [{ assetId: other, amount: 5n }]);
        expect(plan([unrelated, plain, input], { yes: 2n, no: 0n })).toEqual({
            inputs: [{ kind: "wallet", coin: input }, { kind: "wallet", coin: plain }],
            outputs: [
                { script: box, amount: 330n, assets: [share("yes", 2n)] },
                { script: owner.ownerScript, amount: 500n, assets: [] },
            ],
        });
        expect(() => plan([unrelated, input], { yes: 2n, no: 0n })).toThrow();
    });

    it("requires a funded change output when the target coin also carries another asset", async () => {
        const { owner, other, share, plan } = await setup();
        const leftover = { assetId: other, amount: 1n };
        const input = coin(1, 330, [share("yes", 1n), leftover]);
        expect(() => plan([input], { yes: 1n, no: 0n })).toThrow();
        expect(plan([input, coin(2, 330)], { yes: 1n, no: 0n }).outputs[1]).toEqual({
            script: owner.ownerScript, amount: 330n, assets: [leftover],
        });
    });

    it.each([
        { yes: 0n, no: 0n },
        { yes: -1n, no: 3n },
        { yes: 1n, no: 1n },
        { yes: 3n, no: 1n },
        { yes: 2n, no: 0n },
    ])("rejects an empty, negative or stale share summary ($yes yes, $no no)", async expected => {
        const { share, plan } = await setup();
        expect(() => plan([coin(1, 1000, [share("yes", 2n), share("no", 1n)])], expected)).toThrow();
    });

    it("rejects duplicate outpoints", async () => {
        const { share, plan } = await setup();
        const input = coin(1, 330, [share("yes", 1n)]);
        expect(() => plan([input, { ...input }], { yes: 2n, no: 0n })).toThrow();
    });

    it.each([{ isSpent: true }, { isSwept: true }, { settledBy: "b".repeat(64) }])(
        "excludes shares unavailable on the original output (%j)", async unavailable => {
            const { share, plan } = await setup();
            const stale = { ...coin(1, 330, [share("yes", 1n)]), ...unavailable };
            const input = coin(2, 330, [share("yes", 1n)]);
            expect(() => plan([stale, input], { yes: 2n, no: 0n })).toThrow();
            expect(plan([stale, input], { yes: 1n, no: 0n }).inputs).toEqual([{ kind: "wallet", coin: input }]);
        },
    );

    it.each([undefined, 1, 2] as const)("rejects an old market version (%s)", async vaultVersion => {
        const { ark, v3, owner, share } = await setup();
        const input = coin(1, 330, [share("yes", 1n)]);
        expect(() => planClaimDeposit(ark, { ...v3, vaultVersion }, owner, [input], { yes: 1n, no: 0n })).toThrow();
    });
});
