import { hex } from "@scure/base";
import { attestationMessage, evidenceDigest, signAttestation } from "../core/attestation.js";
import { definitionHash } from "../core/definition.js";
import type { VaultTerms } from "../core/market.js";
import { BINARY_VECTORS } from "../core/payout.js";
import { demoDefinition, demoOutcome } from "../shared/demo.js";
import { acceptCertificate } from "./certificates.js";
import { now } from "./db.js";
import type { Deps, MarketRow } from "./markets.js";

export function certifyRace(d: Deps, market: MarketRow, terms: VaultTerms): void {
    const { cfg, devOracleKey } = d;
    if (cfg.APM_NETWORK !== "regtest" || !cfg.DEV_ENDPOINTS || !cfg.DEV_ORACLE_SECRET || !devOracleKey) return;
    if (market.kind !== "custom" || market.oracle_policy !== "dev-oracle" || !market.vault_txid || market.close_at * 1000 > Date.now()) return;
    if (definitionHash(demoDefinition(market.close_at * 1000)) !== market.definition_hash || terms.oracleKeys.some(k => hex.encode(k) !== devOracleKey)) return;
    const outcome = demoOutcome(market.vault_txid);
    const vector = BINARY_VECTORS[outcome];
    const record = { policy: "regtest-sprint", vaultTxid: market.vault_txid, outcome };
    const digest = evidenceDigest(record);
    acceptCertificate(d, market.id, terms, {
        outcome, numerators: vector.numerators.map(String), denominator: String(vector.denominator),
        evidenceDigest: hex.encode(digest), signer: devOracleKey, sourceBlock: null, issuedAt: now(),
        signature: hex.encode(signAttestation(hex.decode(cfg.DEV_ORACLE_SECRET), attestationMessage(terms.binding, digest, vector))),
    }, record);
}
