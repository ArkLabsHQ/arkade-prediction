import type { MarketJson } from "../shared/api.js";
import { BINARY_VECTORS, redemptionPayout } from "../core/payout.js";

type MarketState = Pick<MarketJson, "status" | "terms" | "closeAt" | "vault" | "resolution">;

export function canTradeMarket(m: MarketState, now: number): boolean {
    return m.status === "open" && m.vault.phase === "open" && m.terms !== null && now < Date.parse(m.closeAt)
        && m.resolution.status !== "source-final" && m.resolution.status !== "certified";
}

export function marketTimelineState(m: MarketState, now: number): {
    step: "listed" | "trading" | "result" | "payouts";
    title: string;
    detail: string;
} {
    if (m.vault.phase === "resolved" && m.vault.outcome && m.terms) {
        return {
            step: "payouts", title: "Payouts available",
            detail: "Collect your winnings under Your bets. Automatic payouts go straight to your wallet once processed.",
        };
    }
    if (m.status === "failed" || m.status === "hidden") {
        return { step: "listed", title: "Market unavailable", detail: "Trading is unavailable on this market." };
    }
    if (!m.terms || m.status === "activating") {
        return { step: "listed", title: "Preparing market", detail: "Trading can open once the vault is funded and verified." };
    }
    if (m.vault.phase === "resolved" || m.status === "resolved") {
        return { step: "result", title: "Result unavailable", detail: "Payout details are unavailable while the result is being checked." };
    }
    const closeAt = Date.parse(m.closeAt);
    if (!Number.isFinite(closeAt)) {
        return { step: "listed", title: "Schedule unavailable", detail: "Trading is unavailable while the closing time is unknown." };
    }
    if (m.status === "closed" || m.status === "resolving" || now >= closeAt) {
        if (m.status === "resolving" || m.resolution.status === "certified") {
            return { step: "result", title: "Finalizing result", detail: "The result is signed. Payouts open after the vault records it." };
        }
        const fallbackAt = Number(m.terms.timeoutAtUnix) * 1000;
        if (fallbackAt > 0 && now >= fallbackAt) {
            return { step: "result", title: "Fallback available", detail: "If the fallback settles this market, both outcomes pay half per share." };
        }
        return { step: "result", title: "Waiting for result", detail: "Trading is closed. Payouts open once the result is recorded in the vault." };
    }
    if (!canTradeMarket(m, now)) {
        return { step: "trading", title: "Trading paused", detail: "The result was reported early. Settlement starts after the scheduled close. You can still cancel open orders." };
    }
    return { step: "trading", title: "Trading open", detail: "Bet or cash out at available prices, or set your own price." };
}

export function marketPayout(m: Pick<MarketJson, "terms" | "vault">) {
    const { phase, outcome } = m.vault;
    if (phase !== "resolved" || !outcome || !m.terms) return null;
    const unit = BigInt(m.terms.unitSats);
    const vector = BINARY_VECTORS[outcome];
    return { outcome, yes: redemptionPayout([1n, 0n], vector, unit), no: redemptionPayout([0n, 1n], vector, unit) };
}