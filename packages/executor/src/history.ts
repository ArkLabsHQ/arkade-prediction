import type { VirtualCoin } from "@arkade-os/sdk";

type IndexedOutput = Pick<VirtualCoin,
    "txid" | "vout" | "script" | "value" | "assets" | "settledBy" | "commitmentTxIds" | "isPreconfirmed"
>;

function assets(coin: IndexedOutput) {
    return (coin.assets ?? []).map(a => a.assetId + ":" + a.amount).sort().join(",");
}

/** Follow exact batch replacements in the full indexed history of one covenant script. */
export function traceRenewals<T extends IndexedOutput>(
    history: readonly T[], origin: Pick<IndexedOutput, "txid" | "vout" | "script">,
): { coin: T; commitments: string[] } | undefined {
    const matches = history.filter(v => v.script === origin.script && v.txid === origin.txid && v.vout === origin.vout);
    if (!matches.length) return;
    if (matches.length !== 1) throw new Error("Ambiguous original output");
    let coin = matches[0]!;
    if (!coin.settledBy) return { coin, commitments: [] };

    const balances = assets(coin);
    const replacements = new Map<string, T[]>();
    const inputs = new Map<string, number>();
    for (const candidate of history) {
        if (candidate.script !== origin.script || candidate.value !== coin.value || assets(candidate) !== balances) continue;
        const batch = candidate.settledBy;
        if (batch) inputs.set(batch, (inputs.get(batch) ?? 0) + 1);
        if (candidate.isPreconfirmed !== false || candidate.commitmentTxIds?.length !== 1) continue;
        const id = candidate.commitmentTxIds[0]!;
        const group = replacements.get(id) ?? [];
        group.push(candidate);
        replacements.set(id, group);
    }
    const seen = new Set<string>();
    while (coin.settledBy) {
        const batch = coin.settledBy;
        if (seen.has(batch)) throw new Error("Circular renewal history");
        seen.add(batch);
        const next = replacements.get(batch);
        if (!next) return;
        if (inputs.get(batch) !== 1 || next.length !== 1) throw new Error("Ambiguous renewal output");
        coin = next[0]!;
    }
    return { coin, commitments: [...seen] };
}
