import { hex } from "@scure/base";
import { claimBoxContract } from "../core/claimBox.js";
import type { BoxJson, RegisterBoxRequest } from "../shared/api.js";
import { all, now, one, run, type Db } from "./db.js";
import { HttpError, getMarket, marketTerms, type Deps } from "./markets.js";

export interface BoxRow {
    script: string;
    market_id: string;
    owner: string;
    owner_script: string;
    status: "watching" | "claimed";
}

/** Registration only makes the keeper watch the box; the box script itself fixes owner and payout address. */
export function registerBox(d: Deps, req: RegisterBoxRequest): BoxRow {
    const market = getMarket(d.db, req.marketId);
    const terms = market && marketTerms(market);
    if (!terms) throw new HttpError(404, "market", "unknown or inactive market");
    if (!/^[0-9a-f]{64}$/.test(req.owner) || !/^5120[0-9a-f]{64}$/.test(req.ownerScript)) throw new HttpError(400, "owner", "owner must be x-only hex and ownerScript a P2TR pkScript");
    const script = hex.encode(claimBoxContract(d.net.ark, terms, { owner: hex.decode(req.owner), ownerScript: hex.decode(req.ownerScript) }).pkScript);
    const t = now();
    run(d.db, "INSERT OR IGNORE INTO boxes(script, market_id, owner, owner_script, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", script, req.marketId, req.owner, req.ownerScript, t, t);
    return one<BoxRow>(d.db, "SELECT * FROM boxes WHERE script = ?", script)!;
}

const BATCH_SIZE = 48;

/** A paid script can receive more shares. Revisit one page per pass and keep checking funded boxes. */
export class BoxScanner {
    private after = "";
    private funded = new Map<string, BoxRow>();

    async scan(d: Deps) {
        const paid = all<BoxRow>(d.db, "SELECT * FROM boxes WHERE status = 'claimed' AND script > ? ORDER BY script LIMIT ?",
            this.after, BATCH_SIZE + 1);
        const boxes = new Map(this.funded);
        for (const b of all<BoxRow>(d.db, "SELECT * FROM boxes WHERE status = 'watching'")) boxes.set(b.script, b);
        for (const b of paid.slice(0, BATCH_SIZE)) boxes.set(b.script, b);

        const scripts = [...boxes.keys()];
        const found = [];
        for (let i = 0; i < scripts.length; i += BATCH_SIZE) {
            const batch = scripts.slice(i, i + BATCH_SIZE);
            const { vtxos } = await d.net.indexer.getVtxos({ scripts: batch, spendableOnly: true });
            for (const v of vtxos) {
                if (v.isSpent || v.isSwept || v.settledBy || !batch.includes(v.script)) continue;
                found.push({ box: boxes.get(v.script)!, coin: {
                    txid: v.txid, vout: v.vout, value: v.value, assets: v.assets, expiresAt: v.expiresAt,
                } });
            }
        }
        this.funded = new Map(found.map(({ box }) => [box.script, box]));
        this.after = paid.length > BATCH_SIZE ? paid[BATCH_SIZE - 1]!.script : "";
        return found;
    }
}

export const boxesByOwner = (db: Db, ownerScript: string) => all<BoxRow>(db, "SELECT * FROM boxes WHERE owner_script = ?", ownerScript);

export async function boxJson(d: Deps, b: BoxRow): Promise<BoxJson> {
    const { vtxos } = await d.net.indexer.getVtxos({ scripts: [b.script], spendableOnly: true });
    const live = vtxos.filter(v => v.script === b.script && !v.isSpent && !v.isSwept && !v.settledBy);
    return {
        script: b.script, marketId: b.market_id, owner: b.owner, ownerScript: b.owner_script, status: live.length ? "watching" : b.status,
        coins: live.map((v) => ({
            txid: v.txid, vout: v.vout, valueSats: String(v.value),
            assets: (v.assets ?? []).map((a) => ({ assetId: a.assetId, amount: a.amount.toString() })),
            expiresAt: v.expiresAt?.toISOString() ?? null,
        })),
    };
}
