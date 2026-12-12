import { describe, expect, it } from "vitest";
import type { MarketJson } from "../../../src/shared/api.js";
import { boardPrice, compareMarkets, liveWindow, marketView } from "../../../src/web/board.js";
import { walletReturn } from "../../../src/web/destinations.js";

const now = Date.parse("2030-01-02T00:00:00Z");
const at = (delta: number) => new Date(now + delta).toISOString();
const open = {
    id: "ab".repeat(16),
    status: "open",
    closeAt: at(1_000),
    terms: { unitSats: "1000" },
    vault: { phase: "open", outcome: null },
    resolution: { status: "pending" },
    outcomes: ["Aurora", "Boreal"],
    book: { yes: { bid: null, ask: "630" }, no: { bid: null, ask: "520" } },
    source: { startsAt: at(-1), referencePrices: [{ outcome: "Boreal", price: "0.49", asOf: at(-1) }] },
} as MarketJson;
const settled = { ...open, vault: { ...open.vault, phase: "resolved", outcome: "invalid" } } as const;

describe("market listings", () => {
    it("lists tradable markets first by deadline, then pending and final results", () => {
        const later = { ...open, closeAt: at(2_000) };
        const closed = { ...open, closeAt: at(0) };
        const markets = [settled, closed, later, open];
        expect(markets.sort((a, b) => compareMarkets(a, b, now))).toEqual([open, later, closed, settled]);
        expect(marketView(closed, now)).toBe("waiting");
        expect(marketView(settled, now)).toBe("results");
        expect(marketView({ ...settled, terms: null }, now)).toBe("waiting");
    });

    it("keeps closed and early certified results off the live board", () => {
        expect(liveWindow(open, now)).toBe(true);
        expect(liveWindow(open, now + 1_000)).toBe(false);
        const early = { ...open, resolution: { ...open.resolution, status: "certified" } };
        expect(liveWindow(early, now)).toBe(false);
        expect(marketView(early, now)).toBe("waiting");
    });

    it("shows each executable price independently, using only matching references without an ask", () => {
        expect(boardPrice(open, 0).fraction).toBe(0.63);
        expect(boardPrice(open, 1)).toEqual({ ask: "520", fraction: 0.52, reference: null });
        const empty = { ask: null, bid: null };
        const m = { ...open, book: { yes: empty, no: empty } };
        expect(boardPrice(m, 0)).toEqual({ ask: null, fraction: null, reference: null });
        expect(boardPrice(m, 1)).toEqual({ ask: null, fraction: 0.49, reference: "0.49" });
    });
});

describe("returning from wallet setup", () => {
    it("preserves the trade side, outcome and saved search", () => {
        const path = "/markets/" + open.id + "?o=no&trade=sell";
        expect(walletReturn(path)).toEqual({ path, label: "market" });
        expect(walletReturn("/markets?v=results&q=test")?.path).toBe("/markets?v=results&q=test");
    });

    it.each(["//elsewhere.test", "https://elsewhere.test", "/operator", "/markets/../wallet", "/create#other", null])(
        "ignores an unknown destination %s", value => expect(walletReturn(value)).toBeNull(),
    );
});
