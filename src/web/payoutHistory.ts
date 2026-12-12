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
