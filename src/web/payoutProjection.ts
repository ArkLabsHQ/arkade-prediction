import { BINARY_VECTORS, redemptionPayout } from "../core/payout.js";
import type { CoinJson, MarketJson } from "../shared/api.js";

export interface PayoutProjection {
    yes: bigint;
    no: bigint;
    deposit: bigint;
    maximum: bigint;
    expected: bigint | null;
}

function positiveAmount(value: unknown): bigint | null {
    return typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? BigInt(value) : null;
}

export function payoutProjection(market: MarketJson, coins: readonly CoinJson[]): PayoutProjection | null {
    const { terms, vault } = market;
    const shares = terms?.assets;
    const unit = positiveAmount(terms?.unitSats);
    if (!shares?.yes || !shares.no || !shares.ctrl || new Set([shares.yes, shares.no, shares.ctrl]).size !== 3 ||
        unit === null || !Array.isArray(coins) || coins.length === 0) return null;
    const outcome = vault.phase === "resolved" ? vault.outcome : null;
    if (outcome !== null && !Object.hasOwn(BINARY_VECTORS, outcome)) return null;

    let yes = 0n;
    let no = 0n;
    let deposit = 0n;
    let expected = 0n;
    const seen = new Set<string>();
    for (const coin of coins) {
        if (!coin || typeof coin.txid !== "string" || !/^[0-9a-f]{64}$/.test(coin.txid) ||
            !Number.isSafeInteger(coin.vout) || coin.vout < 0 || !Array.isArray(coin.assets)) return null;
        const id = coin.txid + ":" + coin.vout;
        const value = positiveAmount(coin.valueSats);
        if (seen.has(id) || value === null || coin.assets.length === 0) return null;
        seen.add(id);

        let coinYes = 0n;
        let coinNo = 0n;
        for (const asset of coin.assets) {
            const amount = positiveAmount(asset?.amount);
            if (amount === null) return null;
            if (asset.assetId === shares.yes && coinYes === 0n) coinYes = amount;
            else if (asset.assetId === shares.no && coinNo === 0n) coinNo = amount;
            else return null;
        }
        yes += coinYes;
        no += coinNo;
        deposit += value;
        if (outcome) expected += redemptionPayout([coinYes, coinNo], BINARY_VECTORS[outcome], unit);
    }

    const best = yes >= no ? BINARY_VECTORS.yes : BINARY_VECTORS.no;
    return {
        yes, no, deposit,
        maximum: deposit + redemptionPayout([yes, no], best, unit),
        expected: outcome ? deposit + expected : null,
    };
}