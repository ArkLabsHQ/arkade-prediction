import type { ExecutorDelegation } from "@arkade-os/sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { marketContracts, type Contract } from "../../../src/core/market.js";
import { artifactFor } from "../../../src/core/programs.js";
import { Delegations } from "../../../src/server/delegations.js";
import { fundedMarket, offlineArk } from "../core/offline.js";

let contract: Contract;
beforeAll(async () => {
    const { ark } = await offlineArk();
    contract = marketContracts(ark, fundedMarket(ark).terms).vault;
});

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => vi.useRealTimers());

function harness() {
    const requests: { resolve(value: ExecutorDelegation): void; reject(error: Error): void }[] = [];
    const ensure = vi.fn(() => new Promise<ExecutorDelegation>((resolve, reject) => {
        requests.push({ resolve, reject });
    }));
    const remote = { ensure, ensureOfferSettlement: ensure };
    const manager = new Delegations(remote, 3600);
    const derive = vi.fn(() => contract);
    const log = vi.fn();
    const pass = (...ids: string[]) => {
        for (const id of ids) manager.watch(id, derive, log);
        manager.finishPass();
    };
    const resolve = (index: number) => requests[index]!.resolve({
        id: index + 1, inputs: [], status: "active", templateId: "test-template", variables: {},
    });
    const reject = (index: number) => requests[index]!.reject(new Error("Executor disconnected"));
    return { manager, ensure, derive, log, pass, resolve, reject };
}

describe("keeper executor watches", () => {
    it("deduplicates in-flight and active watches, then checks the remote at the refresh deadline", async () => {
        const h = harness();
        h.pass("vault", "vault");
        h.pass("vault");
        expect(h.ensure).toHaveBeenCalledExactlyOnceWith(artifactFor(contract.program), contract, { beforeExpirySeconds: 3600 });
        expect(h.derive).toHaveBeenCalledTimes(1);
        expect(h.manager.health()).toEqual({ ok: true, detail: "0 active, 1 pending, 0 failed" });

        h.resolve(0);
        await vi.advanceTimersByTimeAsync(299_999);
        h.pass("vault");
        expect(h.ensure).toHaveBeenCalledTimes(1);
        expect(h.manager.health()).toEqual({ ok: true, detail: "1 active, 0 pending, 0 failed" });
        await vi.advanceTimersByTimeAsync(1);
        h.pass("vault", "vault");
        expect(h.ensure).toHaveBeenCalledTimes(2);
        h.resolve(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.log).toHaveBeenCalledExactlyOnceWith("executor watch active", { id: "vault", delegation: 1 });
    });

    it("allows eight concurrent remote requests and services the remainder on the next pass", async () => {
        const h = harness();
        const ids = Array.from({ length: 11 }, (_, i) => `offer-${i}`);
        h.pass(...ids);
        h.pass(...ids);
        expect(h.ensure).toHaveBeenCalledTimes(8);
        expect(h.manager.health()).toEqual({ ok: true, detail: "0 active, 11 pending, 0 failed" });

        for (let i = 0; i < 3; i++) h.resolve(i);
        await vi.advanceTimersByTimeAsync(0);
        h.pass(...ids);
        expect(h.ensure).toHaveBeenCalledTimes(11);
        expect(h.manager.health()).toEqual({ ok: true, detail: "3 active, 8 pending, 0 failed" });

        for (let i = 3; i < 11; i++) h.resolve(i);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.health()).toEqual({ ok: true, detail: "11 active, 0 pending, 0 failed" });
    });

    it("reports failed watches and retries them after the cooldown", async () => {
        const h = harness();
        h.pass("offer");
        h.reject(0);
        await vi.advanceTimersByTimeAsync(14_999);
        h.pass("offer");
        expect(h.ensure).toHaveBeenCalledTimes(1);
        expect(h.manager.health()).toEqual({ ok: false, detail: "0 active, 0 pending, 1 failed" });

        await vi.advanceTimersByTimeAsync(1);
        h.pass("offer");
        expect(h.ensure).toHaveBeenCalledTimes(2);
        h.resolve(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.health()).toEqual({ ok: true, detail: "1 active, 0 pending, 0 failed" });
    });

    it("forgets removed watches and ignores old remote completions after they reappear", async () => {
        const h = harness();
        h.pass("offer");
        h.pass();
        expect(h.manager.health()).toEqual({ ok: true, detail: "0 active, 0 pending, 0 failed" });
        h.pass("offer");
        expect(h.ensure).toHaveBeenCalledTimes(2);

        h.reject(0);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.health()).toEqual({ ok: true, detail: "0 active, 1 pending, 0 failed" });
        h.resolve(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.manager.health()).toEqual({ ok: true, detail: "1 active, 0 pending, 0 failed" });
        h.pass();
        expect(h.manager.health()).toEqual({ ok: true, detail: "0 active, 0 pending, 0 failed" });
    });
});
