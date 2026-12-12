import { describe, expect, it } from "vitest";
import type { MarketJson } from "../../../src/shared/api.js";
import { canTradeMarket, marketPayout, marketTimelineState } from "../../../src/web/marketStatus.js";

const CLOSE = Date.parse("2030-01-02T00:00:00.000Z");
const FALLBACK = CLOSE + 86_400_000;
const market = {
    status: "open",
    closeAt: new Date(CLOSE).toISOString(),
    terms: {
        assets: { ctrl: "ctrl", yes: "yes", no: "no" },
        unitSats: "9972",
        capSats: "100000",
        oracleKeys: [],
        oracleThreshold: 1,
        binding: "",
        closeAtUnix: String(CLOSE / 1000),
        timeoutAtUnix: String(FALLBACK / 1000),
        exitDelaySeconds: "512",
    },
    vault: { phase: "open", valueSats: "9972", outcome: null, outpoint: "coin:0", expiresAt: null },
    resolution: { status: "pending", detail: "", certificate: null },
} satisfies Pick<MarketJson, "status" | "terms" | "closeAt" | "vault" | "resolution">;

describe("market timeline", () => {
    it("closes trading at the funded market deadline even if its API status is still open", () => {
        expect(canTradeMarket(market, CLOSE - 1)).toBe(true);
        expect(marketTimelineState(market, CLOSE - 1)).toMatchObject({ step: "trading", title: "Trading open" });
        expect(canTradeMarket(market, CLOSE)).toBe(false);
        expect(marketTimelineState(market, CLOSE)).toMatchObject({ step: "result", title: "Waiting for result" });
    });

    it("keeps trading unavailable when the schedule is missing or the server already closed trading", () => {
        const unscheduled = { ...market, closeAt: "" };
        expect(canTradeMarket(unscheduled, CLOSE - 1)).toBe(false);
        expect(marketTimelineState(unscheduled, CLOSE - 1).title).toBe("Schedule unavailable");
        const closed = { ...market, status: "closed" } as const;
        expect(canTradeMarket(closed, CLOSE - 1)).toBe(false);
        expect(marketTimelineState(closed, CLOSE - 1).title).toBe("Waiting for result");
    });

    it("distinguishes initial funding, an early certificate and settlement after close", () => {
        const pending = { ...market, status: "activating", terms: null } as const;
        expect(canTradeMarket(pending, CLOSE - 1)).toBe(false);
        expect(marketTimelineState(pending, CLOSE - 1).step).toBe("listed");
        const certified = { ...market, resolution: { ...market.resolution, status: "certified" } };
        expect(canTradeMarket(certified, CLOSE - 1)).toBe(false);
        expect(marketTimelineState(certified, CLOSE - 1).title).toBe("Trading paused");
        expect(marketTimelineState(certified, CLOSE).title).toBe("Finalizing result");
        expect(marketPayout(certified)).toBeNull();
    });

    it("does not mistake the fallback date for confirmed payouts", () => {
        expect(marketTimelineState(market, FALLBACK - 1).title).toBe("Waiting for result");
        expect(marketTimelineState(market, FALLBACK).title).toBe("Fallback available");
        expect(marketPayout(market)).toBeNull();
    });

    it.each([
        { outcome: "yes", yes: 9_972n, no: 0n },
        { outcome: "no", yes: 0n, no: 9_972n },
        { outcome: "invalid", yes: 4_986n, no: 4_986n },
    ] as const)("shows actual vault payout for $outcome", (payout) => {
        const settled = { ...market, vault: { ...market.vault, phase: "resolved", outcome: payout.outcome } } as const;
        expect(canTradeMarket(settled, CLOSE - 1)).toBe(false);
        expect(marketTimelineState(settled, CLOSE).step).toBe("payouts");
        expect(marketPayout(settled)).toEqual(payout);
    });
});