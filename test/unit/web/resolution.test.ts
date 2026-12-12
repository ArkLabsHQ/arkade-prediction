import { hex } from "@scure/base";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveMarket } from "../../../src/core/actions.js";
import { attestorPublicKey, signAttestation } from "../../../src/core/attestation.js";
import { verifyCertificate } from "../../../src/core/certificate.js";
import type { VaultTerms } from "../../../src/core/market.js";
import type { BinaryOutcome } from "../../../src/core/payout.js";
import type { CertificateJson, ConfigJson, MarketJson } from "../../../src/shared/api.js";
import type { Chain, Session } from "../../../src/web/chain.js";
import { resolveAsOracle, retryResult, retrySignedResults } from "../../../src/web/resolution.js";
import { readLog, updateLog } from "../../../src/web/txlog.js";
import { verifiedTerms } from "../../../src/web/verify.js";

vi.mock("../../../src/core/actions.js", async original => ({
    ...await original<typeof import("../../../src/core/actions.js")>(), resolveMarket: vi.fn(),
}));
vi.mock("../../../src/web/verify.js", () => ({ verifiedTerms: vi.fn() }));

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
});

function fixture() {
    const bytes = new Uint8Array(32).fill(9);
    const key = attestorPublicKey("schnorr", bytes);
    const binding = new Uint8Array(32).fill(12);
    const storage = new Map<string, string>();
    const setItem = vi.fn((k: string, value: string) => storage.set(k, value));
    vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem });
    const sign = vi.fn(async (message: Uint8Array) => signAttestation(bytes, message));
    const s = { script: hex.encode(key), pubkey: hex.encode(key), identity: { signMessage: sign },
        keystore: { secrets: { oracleKeys: {} } } } as unknown as Session;
    const chain = { ctx: {} } as Chain;
    const terms = { binding, oracleKeys: [key], oracleThreshold: 1, closeAt: 1n } as VaultTerms;
    vi.mocked(verifiedTerms).mockResolvedValue(terms);
    const config = { network: "regtest", deploymentId: "test" } as ConfigJson;
    const market = {
        id: "ab".repeat(16), question: "Who won?", status: "closed", outcomes: ["Aurora", "Boreal"],
        terms: { binding: hex.encode(binding), oracleKeys: [s.pubkey] },
        vault: { phase: "open", outcome: null }, resolution: { certificate: null },
    } as MarketJson;
    const log = () => readLog(s.script).find(e => e.kind === "attest")!;
    const seen: CertificateJson[] = [];
    const submit = vi.mocked(resolveMarket).mockImplementation(async () => {
        seen.push(log().result!.certificate);
        return { txid: "bb".repeat(32) };
    });
    const post = vi.fn(async (_body: CertificateJson) => Response.json({ accepted: true, quorum: true }));
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
        if (path === "/api/markets/" + market.id && init.method === "GET") return Response.json(market);
        if (path === "/api/markets/" + market.id + "/certificates" && init.method === "POST") return post(JSON.parse(String(init.body)));
        throw new Error("Unexpected request");
    });
    vi.stubGlobal("fetch", fetch);
    const resolve = (outcome: BinaryOutcome = "yes") => resolveAsOracle(chain, s, config, market, outcome, "A private note", vi.fn());
    const retry = () => retryResult(chain, s, config, log().id);
    const interrupt = async () => {
        post.mockRejectedValueOnce(new Error("lost reply"));
        await resolve();
        expect(log().status).toBe("signed");
        return log().result!.certificate;
    };
    return { terms, s, chain, config, market, log, seen, sign, submit, post, fetch, setItem, resolve, retry, interrupt };
}

describe("creator result delivery", () => {
    it("stores the signed result before resolving and retries the same public certificate after settlement", async () => {
        const f = fixture();
        const signed = await f.interrupt();
        expect(f.seen).toEqual([signed]);
        expect(verifyCertificate(f.terms, signed)).toBe(true);
        expect(JSON.stringify(f.log())).not.toContain("A private note");
        f.market.vault.phase = "resolved";
        f.market.vault.outcome = "yes";
        await retrySignedResults(f.chain, f.s, f.config);
        await f.retry();
        expect(f.post.mock.calls).toEqual([[signed], [signed]]);
        expect(f.sign).toHaveBeenCalledTimes(1);
        expect(f.submit).toHaveBeenCalledTimes(1);
        expect(f.log()).toMatchObject({ status: "delivered", error: undefined });
    });

    it("recognizes the accepted signature after losing the reply, even with a server timestamp", async () => {
        const f = fixture();
        const signed = await f.interrupt();
        f.market.resolution.certificate = { ...signed, issuedAt: "2030-01-01T00:00:00Z" };
        await f.retry();
        expect(f.log().status).toBe("delivered");
        expect(f.post).toHaveBeenCalledTimes(1);
        await expect(f.resolve("no")).rejects.toThrow(/latest decision/);
        expect(f.sign).toHaveBeenCalledTimes(1);
    });

    it("hands a split result to the keeper even when direct resolution fails", async () => {
        const f = fixture();
        f.submit.mockRejectedValueOnce(new Error("unavailable"));
        await f.resolve("invalid");
        expect(f.post).toHaveBeenCalledWith(expect.objectContaining({ outcome: "invalid", numerators: ["1", "1"], denominator: "2" }));
        expect(f.log().status).toBe("delivered");
        await expect(f.resolve("no")).rejects.toThrow(/already signed/);
        expect(f.sign).toHaveBeenCalledTimes(1);
    });

    it("prevents concurrent choices while the first result is being prepared", async () => {
        const f = fixture();
        const one = f.resolve("no");
        await expect(f.resolve("yes")).rejects.toThrow(/progress/);
        await one;
        expect(f.sign).toHaveBeenCalledTimes(1);
        expect(f.log().outcome).toBe("no");
    });

    it("does not submit if storage is unavailable or the market is not closed", async () => {
        const f = fixture();
        f.market.status = "open";
        await expect(f.resolve()).rejects.toThrow(/latest decision/);
        f.market.status = "closed";
        f.terms.closeAt = 4_000_000_000n;
        await expect(f.resolve()).rejects.toThrow(/not closed/);
        expect(f.sign).not.toHaveBeenCalled();
        f.terms.closeAt = 1n;
        f.setItem.mockImplementation(() => { throw new Error("Storage full"); });
        await expect(f.resolve()).rejects.toThrow("Storage full");
        expect(f.submit).not.toHaveBeenCalled();
        expect(f.post).not.toHaveBeenCalled();
    });

    it("leaves a refused certificate pending and does not post it to a different deployment", async () => {
        const f = fixture();
        f.post.mockResolvedValueOnce(Response.json({ accepted: false }));
        await f.resolve();
        expect(f.log().status).toBe("signed");
        f.fetch.mockClear();
        await retrySignedResults(f.chain, f.s, { ...f.config, deploymentId: "other" });
        await retrySignedResults(f.chain, f.s, { ...f.config, network: "other" });
        expect(f.fetch).not.toHaveBeenCalled();
    });

    it("keeps a failed audit pending without sending a certificate", async () => {
        const f = fixture();
        await f.interrupt();
        vi.mocked(verifiedTerms).mockRejectedValueOnce(new Error("funding mismatch"));
        await expect(f.retry()).rejects.toThrow("funding mismatch");
        expect(f.log()).toMatchObject({ status: "signed", error: "funding mismatch" });
        expect(f.post).toHaveBeenCalledTimes(1);
    });

    it("does not deliver an entry that changed while fetching market state", async () => {
        const f = fixture();
        await f.interrupt();
        f.fetch.mockImplementationOnce(async () => {
            updateLog(f.s.script, f.log().id, { status: "delivered" });
            return Response.json(f.market);
        });
        await expect(f.retry()).rejects.toThrow(/changed/);
        expect(f.log().status).toBe("delivered");
        expect(f.post).toHaveBeenCalledTimes(1);
    });

    it("does not re-sign when a second tab reports an existing decision", async () => {
        const f = fixture();
        const signed = await f.interrupt();
        f.market.resolution.certificate = signed;
        f.setItem("apm.log." + f.s.script, "[]");
        await expect(f.resolve("no")).rejects.toThrow(/latest decision/);
        expect(f.sign).toHaveBeenCalledTimes(1);
        expect(f.submit).toHaveBeenCalledTimes(1);
    });

    it("refuses a different market binding, signer, evidence, or vault outcome on retry", async () => {
        const f = fixture();
        const signed = await f.interrupt();
        const original = f.market.terms!.binding;
        f.market.terms!.binding = "ff".repeat(32);
        await expect(f.retry()).rejects.toThrow(/changed/);
        f.market.terms!.binding = original;
        f.market.vault.outcome = "no";
        await expect(f.retry()).rejects.toThrow(/different result/);
        f.market.vault.outcome = null;
        const wallet = f.s.pubkey;
        f.s.pubkey = "ef".repeat(32);
        await expect(f.retry()).rejects.toThrow(/saved signature/);
        f.s.pubkey = wallet;
        const changed = { ...signed, evidenceDigest: "01".repeat(32) };
        updateLog(f.s.script, f.log().id, { result: { ...f.log().result!, certificate: changed } });
        await expect(f.retry()).rejects.toThrow(/saved signature/);
        expect(f.post).toHaveBeenCalledTimes(1);
        expect(f.log().status).toBe("signed");
    });
});
