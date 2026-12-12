import { identifyFundedVault, type AuditSource } from "../core/audit.js";
import type { VaultVersion } from "../core/market.js";
import { termsFromJson, type MarketTermsJson } from "../shared/api.js";
import { all, run, tx, type Db } from "./db.js";

type SavedVault = { id: string; terms: string; genesis_txid: string | null; vault_txid: string | null };

export async function identifyFundedVaults(db: Db, net: AuditSource): Promise<number> {
    const rows = all<SavedVault>(db, "SELECT id, terms, genesis_txid, vault_txid FROM markets WHERE terms IS NOT NULL ORDER BY id");
    const updates: { row: SavedVault; vaultVersion: VaultVersion }[] = [];
    for (const row of rows) {
        try {
            const json = JSON.parse(row.terms) as MarketTermsJson;
            if (json.vaultVersion !== undefined || !Array.isArray(json.oracleKeys)) continue;
            if (!row.genesis_txid || !row.vault_txid) throw new Error("original funding transaction IDs are missing");
            const terms = termsFromJson(json);
            const candidates = ([1, 2] as const).map((vaultVersion) => ({ ...terms, vaultVersion }));
            const { vaultVersion } = await identifyFundedVault(net, row.genesis_txid, row.vault_txid, candidates);
            updates.push({ row, vaultVersion });
        } catch (error) {
            throw new Error(`market ${row.id} vault version cannot be recovered: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
    }
    if (updates.length === 0) return 0;
    return tx(db, () => {
        for (const { row, vaultVersion } of updates) {
            const result = run(db, `UPDATE markets SET terms = json_set(terms, '$.vaultVersion', ?)
                WHERE id = ? AND terms = ? AND genesis_txid = ? AND vault_txid = ?`,
                vaultVersion, row.id, row.terms, row.genesis_txid, row.vault_txid);
            if (result.changes !== 1) throw new Error(`market ${row.id} changed during vault version recovery`);
        }
        return updates.length;
    });
}
