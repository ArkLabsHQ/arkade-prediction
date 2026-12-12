import { assetIdOf, isAssetId } from "../core/assets.js";
import { BINARY_VECTORS, redemptionPayout, type BinaryOutcome } from "../core/payout.js";
import type { MarketJson } from "../shared/api.js";

export function walletClaim(
    market: Pick<MarketJson, "vault" | "terms">, assets: ReadonlyMap<string, bigint> | undefined,
): { yes: bigint; no: bigint; outcome: BinaryOutcome; payout: bigint } | null {
    const { terms, vault } = market;
    const outcome = vault?.outcome;
    if (!assets || !terms?.assets || vault?.phase !== "resolved" ||
        typeof outcome !== "string" || !Object.hasOwn(BINARY_VECTORS, outcome)) return null;

    const { ctrl, yes: yesId, no: noId } = terms.assets;
    const yes = assets.get(yesId) ?? 0n;
    const no = assets.get(noId) ?? 0n;
    if (typeof yes !== "bigint" || typeof no !== "bigint" || yes < 0n || no < 0n || yes + no === 0n) return null;
    if (typeof terms.unitSats !== "string" || !/^[1-9][0-9]*$/.test(terms.unitSats) || !isAssetId(ctrl)) return null;

    const issuance = ctrl.slice(0, 64);
    if (ctrl !== assetIdOf(issuance, 0) || yesId !== assetIdOf(issuance, 1) || noId !== assetIdOf(issuance, 2)) return null;
    return { yes, no, outcome, payout: redemptionPayout([yes, no], BINARY_VECTORS[outcome], BigInt(terms.unitSats)) };
}
