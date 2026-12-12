import { hex } from "@scure/base";
import { claimBoxContract, claimBoxReceipts } from "../core/claimBox.js";
import type { BoxJson, ConfigJson, MarketJson } from "../shared/api.js";
import type { Chain, Session } from "./chain.js";
import { verifiedTerms } from "./verify.js";

export async function verifyPayouts(chain: Chain, config: ConfigJson, session: Session, market: MarketJson, box: BoxJson) {
    const { phase, outcome } = market.vault;
    if (market.id !== box.marketId || phase !== "resolved" || !outcome) throw new Error("Missing market result");
    if (session.script !== box.ownerScript || session.pubkey !== box.owner) throw new Error("Payout belongs to another wallet");
    const terms = await verifiedTerms(chain, config, market);
    const owner = { owner: hex.decode(session.pubkey), ownerScript: hex.decode(session.script) };
    const script = claimBoxContract(chain.ark, terms, owner).pkScript;
    if (hex.encode(script) !== box.script) throw new Error("Unexpected payout address");
    return claimBoxReceipts(chain, terms, outcome, owner);
}

export function payoutProofKey(session: Session, market: MarketJson, box: BoxJson) {
    return JSON.stringify([
        session.script, session.pubkey, market.id, market.genesisTxid, market.vaultTxid, market.vault.outcome,
        market.question, market.rules, market.category, market.outcomes, market.closeAt, market.terms, market.oracle,
        market.source && [market.source.binding, market.source.sourceId, market.source.protocol, market.source.conditionId,
            market.source.questionId, market.source.resolver], box.ownerScript, box.owner, box.script, box.marketId, box.status,
        box.coins.map(c => c.txid + ":" + c.vout).sort(),
    ]);
}

// A receipt can involve several transaction lookups. Keep a long Portfolio from flooding the indexer.
const waiting: Array<() => void> = [];
let available = 2;

export async function schedulePayoutCheck(task: () => Promise<void>): Promise<void> {
    if (available > 0) available--;
    else await new Promise<void>(resume => waiting.push(resume));
    try {
        await task();
    } finally {
        const next = waiting.shift();
        if (next) next();
        else available++;
    }
}
