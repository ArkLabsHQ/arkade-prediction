import { ExecutorRequestError, arkade, type ExecutorDelegation } from "@arkade-os/sdk";
import { describe, expect, it, vi } from "vitest";
import resolvedVault from "../../contracts/artifacts/resolved_vault.json" with { type: "json" };
import sellOffer from "../../contracts/artifacts/sell_offer.json" with { type: "json" };
import { CovenantRenewalExecutor, supportsCovenantRenewal } from "../../packages/executor/src/index.js";

const artifactId = "18".repeat(32);
const templateId = "28".repeat(32);
const address = "tark1executor";
const args = {
    assetTxid: new Uint8Array(32).fill(5), assetGidx: 0n,
    maker: new Uint8Array(32).fill(7), makerProgram: new Uint8Array(32).fill(8),
    price: 250n, minFill: 2n, expiresAt: 0n, exit: 0x400001n,
};
const contract = {
    address,
    pkScript: Uint8Array.of(0x51, 0x20, ...new Uint8Array(32).fill(5)),
    args,
    program: arkade.programFromArtifact(sellOffer, { singleOperatorKey: true }),
};

function service() {
    let active: ExecutorDelegation | undefined;
    const stored = { id: templateId, status: "active", type: "proof", artifactIds: [artifactId], params: [], document: "{}" };
    const provider = {
        getDelegation: vi.fn(async () => {
            if (!active) throw new ExecutorRequestError("delegation not found", 404);
            return { delegation: active, coins: [] };
        }),
        getTemplate: vi.fn(async () => stored),
        registerDelegation: vi.fn(async (templateId: string, variables: Record<string, string>) => {
            active = {
                id: 1, templateId, variables, status: "active",
                inputs: [{ name: "funds", onchain: false, script: `5120${"05".repeat(32)}`, address }],
            };
            return active;
        }),
    };
    const registry = {
        registerArtifact: vi.fn(async (_document: object) => ({ id: artifactId, document: "{}" })),
        registerTemplate: vi.fn(async (_document: object) => stored),
    };
    const create = () => new CovenantRenewalExecutor({ url: "http://127.0.0.1:7080", registryUrl: "http://127.0.0.1:7081" }, provider, registry);
    return { create, provider, registry };
}

describe("covenant renewal registration", () => {
    const opts = { beforeExpirySeconds: 3600 };

    it("creates a reusable proof template and reattaches to the same watch across restarts", async () => {
        const { create, provider, registry } = service();
        const first = await create().ensure(sellOffer, contract, opts);
        const second = await create().ensure(sellOffer, { ...contract, program: {
            ...contract.program, params: contract.program.params?.slice().reverse(),
        } }, opts);
        expect(second.id).toBe(first.id);
        expect(registry.registerArtifact).toHaveBeenCalledWith(sellOffer, expect.anything());
        expect(registry.registerTemplate.mock.calls[0]?.[0]).toEqual(registry.registerTemplate.mock.calls[1]?.[0]);
        expect(registry.registerTemplate.mock.calls[0]?.[0]).toMatchObject({
            format: "template/v1",
            type: "proof",
            inputs: [{ name: "funds", spend: { function: "renew", leaf: "renew" } }],
            outputs: [{ name: "renewed", value: { from: "funds" }, locking: { from: "funds" }, assets: [{ from: "funds" }] }],
            delegation: { schedule: { funds: { before_expiry_seconds: "<renewal_window>" } } },
        });
        expect(provider.registerDelegation).toHaveBeenCalledTimes(1);
        expect(first.variables).toMatchObject({
            arg_0: "",
            arg_1: "05".repeat(32),
            arg_2: "010040",
            arg_4: `02${"07".repeat(32)}`,
            arg_7: "fa00",
            renewal_window: "100e",
        });
    });

    it("reconciles an accepted registration whose response was lost", async () => {
        const { create, provider, registry } = service();
        const register = provider.registerDelegation.getMockImplementation()!;
        provider.registerDelegation.mockImplementationOnce(async (...params) => {
            await register(...params);
            throw new ExecutorRequestError("connection closed after submission");
        });
        const executor = create();
        await expect(executor.ensure(sellOffer, contract, opts)).rejects.toThrow("connection closed");
        await expect(executor.ensure(sellOffer, contract, opts)).resolves.toMatchObject({ id: 1 });
        expect(provider.registerDelegation).toHaveBeenCalledTimes(1);
        expect(registry.registerTemplate).toHaveBeenCalledTimes(1);
    });

    it("does not replace mismatched or cancelled watches", async () => {
        const { create, provider } = service();
        const executor = create();
        const active = await executor.ensure(sellOffer, contract, opts);
        await expect(executor.ensure(sellOffer, contract, { beforeExpirySeconds: 900 })).rejects.toThrow("conflicting");
        await expect(executor.ensure(sellOffer, { ...contract, pkScript: new Uint8Array(34) }, opts))
            .rejects.toThrow("conflicting");
        active.status = "cancelled";
        await expect(executor.ensure(sellOffer, contract, opts)).rejects.toThrow("cancelled");
        expect(provider.registerDelegation).toHaveBeenCalledTimes(1);
    });

    it("fails closed when the address lookup is unavailable or the artifact lacks a native renew leaf", async () => {
        const { create, provider, registry } = service();
        provider.getDelegation.mockRejectedValueOnce(new ExecutorRequestError("proxy 404"));
        const executor = create();
        expect(supportsCovenantRenewal(resolvedVault)).toBe(true);
        const legacy = structuredClone(sellOffer);
        const renew = legacy.functions.find(({ name }) => name === "renew")!;
        renew.leaves[0]!.asm[0] = "<EMULATOR_KEY:renew>";
        expect(supportsCovenantRenewal(legacy)).toBe(false);
        await expect(executor.ensure(legacy, contract, opts)).rejects.toThrow("no supported native renewal leaf");
        expect(registry.registerArtifact).not.toHaveBeenCalled();
        await expect(executor.ensure(sellOffer, contract, opts)).rejects.toThrow("proxy 404");
        expect(provider.registerDelegation).not.toHaveBeenCalled();
    });
});
