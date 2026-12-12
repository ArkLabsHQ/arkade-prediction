import { describe, expect, it } from "vitest";
import { orderExpiry } from "../../../src/web/orderExpiry.js";

const now = new Date(2026, 5, 15, 12, 0).getTime();
const nowSeconds = Math.floor(now / 1000);
const close = String(nowSeconds + 8 * 60);

describe("order expiry", () => {
    it("uses the exact market close, even during its last second", () => {
        expect(orderExpiry("close", close, "", Number(close) * 1000 - 1)).toEqual({
            expiresAt: BigInt(close), afterClose: false,
        });
        expect(orderExpiry("close", close, "", Number(close) * 1000)).toMatchObject({
            expiresAt: 0n, afterClose: false, error: "This market has closed.",
        });
    });

    it.each([
        ["3600", 3600],
        ["86400", 86400],
        ["604800", 604800],
        ["none", 5 * 365 * 86400],
    ] as const)("preserves the %s expiry duration", (choice, seconds) => {
        expect(orderExpiry(choice, close, "", now + 999)).toEqual({
            expiresAt: BigInt(nowSeconds + seconds), afterClose: true,
        });
    });

    it.each([[-1, true], [0, false], [1, false]] as const)(
        "only flags an expiry later than close by comparing exact seconds (%s)", (offset, afterClose) => {
            expect(orderExpiry("3600", String(nowSeconds + 3600 + offset), "", now)).toEqual({
                expiresAt: BigInt(nowSeconds + 3600), afterClose,
            });
        },
    );

    it("accepts a custom local time exactly one minute ahead", () => {
        const custom = "2026-06-15T12:01";
        expect(orderExpiry("custom", close, custom, now)).toEqual({
            expiresAt: BigInt(nowSeconds + 60), afterClose: false,
        });
        expect(orderExpiry("custom", close, custom, now + 1)).toMatchObject({ error: "Pick an expiry at least a minute ahead." });
    });

    it("matches an explicit custom expiry at or beyond the market close", () => {
        expect(orderExpiry("custom", close, "2026-06-15T12:08", now)).toEqual({
            expiresAt: BigInt(close), afterClose: false,
        });
        expect(orderExpiry("custom", close, "2026-06-15T12:08:01", now)).toEqual({
            expiresAt: BigInt(close) + 1n, afterClose: true,
        });
    });

    it.each(["", "2026-06-15", "2026-06-15T12:10Z", "2026-06-31T12:10", "2026-06-15T24:00", "invalid"])(
        "rejects malformed or rolled-over custom times (%s)", custom => {
            expect(orderExpiry("custom", close, custom, now)).toMatchObject({
                expiresAt: 0n, afterClose: false, error: "Choose a valid local date and time.",
            });
        },
    );

    it.each(["", "0", "-1", "1.5", "1e10", "0xff", "8640000000001", "invalid"])(
        "rejects invalid market close seconds (%s)", value => {
            expect(orderExpiry("close", value, "", now)).toMatchObject({
                expiresAt: 0n, afterClose: false, error: "The market's closing time is unavailable.",
            });
        },
    );

    it("rejects unknown expiry options and invalid clock times", () => {
        expect(orderExpiry("600", close, "", now)).toMatchObject({ error: "Choose an expiry for your order." });
        expect(orderExpiry("close", close, "", NaN)).toMatchObject({ error: "The current time is unavailable." });
    });
});
