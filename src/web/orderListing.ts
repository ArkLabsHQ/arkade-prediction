import { hex } from "@scure/base";
import { CARRIER_SATS, cancelOffer } from "../core/actions.js";
import { offerContract } from "../core/offers.js";
import { offerTermsFromJson, offerTermsToJson, type MarketJson, type OfferJson, type PostOfferRequest } from "../shared/api.js";
import { api, ApiError, enc } from "./api.js";
import type { Chain, Session } from "./chain.js";
import { errMsg } from "./format.js";
import { canTradeMarket } from "./marketStatus.js";
import { PENDING, readLog, updateLog, type LogEntry } from "./txlog.js";

class ListingBlocked extends Error {}
class ListingClosed extends ListingBlocked {}

type Owner = Pick<Session, "pubkey" | "script">;
type Listing = LogEntry & { post: PostOfferRequest; txid: string };

function validate(chain: Chain, owner: Owner, entry: Listing) {
    const { marketId, fundingTxid, terms } = entry.post;
    if (entry.kind !== "post" || entry.txid !== fundingTxid || entry.marketId !== marketId ||
        terms.maker !== owner.pubkey || terms.makerScript !== owner.script ||
        !/^[0-9a-f]{64}$/.test(fundingTxid) || !/^[0-9a-f]{32}$/.test(marketId) ||
        (terms.side !== "buy" && terms.side !== "sell") || !entry.qty || BigInt(entry.qty) <= 0n) {
        throw new ListingBlocked("The saved order does not match this wallet or funding transaction.");
    }
    const parsed = offerTermsFromJson(terms);
    const script = hex.encode(offerContract(chain.ark, parsed).pkScript);
    const id = fundingTxid + ":0";
    const matches = (offer: OfferJson) => offer.id === id && offer.script === script && offer.marketId === marketId
        && offer.outcome === entry.outcome && JSON.stringify(offerTermsToJson(offerTermsFromJson(offer.terms))) === JSON.stringify(offerTermsToJson(parsed));
    return { script, id, parsed, matches };
}

async function inspect(chain: Chain, owner: Owner, entry: Listing) {
    const { script, id, parsed, matches } = validate(chain, owner, entry);
    const { txid, post } = entry;
    const path = "/api/markets/" + enc(post.marketId);
    const [{ offers }, { vtxos }] = await Promise.all([
        entry.returnTxid ? { offers: [] } : api<{ offers: OfferJson[] }>(path + "/offers"),
        chain.indexer.getVtxos({ outpoints: [{ txid, vout: 0 }] }),
    ]);
    const coin = vtxos.find(v => v.txid === txid && v.vout === 0);
    if (!coin) throw new Error("Waiting for the indexer to confirm the order deposit.");
    const size = BigInt(entry.qty!);
    const sell = parsed.side === "sell";
    const shares = coin.assets ?? [];
    if (coin.script !== script || BigInt(coin.value) !== (sell ? CARRIER_SATS : size * parsed.priceSats + parsed.reserveSats)
        || (sell ? shares.length !== 1 || shares[0]?.assetId !== parsed.assetId || shares[0].amount !== size : shares.length !== 0)) {
        throw new ListingBlocked("The indexed deposit does not match the saved order.");
    }
    const known = offers.find(o => o.id === id);
    if (known && !matches(known)) throw new ListingBlocked("The listed order does not match your original order.");
    return { coin, known, offers, matches, script, parsed, path };
}

function requireOriginal(coin: { isSpent?: boolean; isSwept?: boolean; settledBy?: string }) {
    if (coin.isSpent || coin.isSwept || coin.settledBy) throw new ListingBlocked("The original deposit is no longer available.");
}

async function reconcile(chain: Chain, owner: Owner, entry: Listing, manual: boolean) {
    const { coin, known, offers, matches, script, parsed, path } = await inspect(chain, owner, entry);
    const { post, txid, returnTxid } = entry;
    if (returnTxid) {
        const { vtxos } = await chain.indexer.getVtxos({ outpoints: [{ txid: returnTxid, vout: 0 }] });
        const paid = vtxos.find(v => v.txid === returnTxid && v.vout === 0);
        const assets = paid?.assets ?? [];
        if (!coin.isSpent || coin.arkTxId !== returnTxid || paid?.script !== owner.script || paid.value !== coin.value ||
            assets.length !== (coin.assets?.length ?? 0) || assets[0]?.assetId !== coin.assets?.[0]?.assetId || assets[0]?.amount !== coin.assets?.[0]?.amount) {
            throw new Error("Waiting for the indexer to confirm the return to your wallet.");
        }
        updateLog(owner.script, entry.id, { status: "cancelled", post: undefined, autoList: undefined, returnOnly: undefined, error: undefined });
        return;
    }
    if (known) return known;
    if (entry.returnOnly || (!manual && !entry.autoList)) return;
    requireOriginal(coin);
    if (offers.some(o => o.script === script && o.status === "open")) {
        throw new ListingBlocked("A different order already uses these terms. Check your open orders.");
    }
    const market = await api<MarketJson>(path);
    if (market.id !== post.marketId || !entry.outcome || entry.outcome === "invalid" ||
        market.terms?.assets[entry.outcome] !== parsed.assetId) {
        throw new ListingBlocked("The market does not match the saved order.");
    }
    if (!canTradeMarket(market, Date.now())) {
        if (Date.parse(market.closeAt) <= Date.now() || market.status === "closed" || market.vault.phase === "resolved") {
            throw new ListingClosed("The market closed before listing.");
        }
        throw new ListingBlocked("Trading is unavailable for this market.");
    }
    if (parsed.expiresAt !== 0n && parsed.expiresAt <= BigInt(Math.floor(Date.now() / 1000))) {
        throw new ListingClosed("The order expired before listing.");
    }

    const current = readLog(owner.script).find(e => e.id === entry.id);
    if (!current?.post || current.returnTxid || !PENDING.includes(current.status) || current.txid !== txid || (!manual && !current.autoList)) return;
    const listed = await api<OfferJson>("/api/offers", { body: post });
    if (!matches(listed)) throw new ListingBlocked("The listing response does not match your original order.");
    return listed;
}

const active = new Map<string, Promise<OfferJson | undefined>>();

const lockKey = (owner: Owner, logId: string) => "apm.listing." + owner.script + "." + logId;

async function locked<T>(key: string, run: () => Promise<T>): Promise<T> {
    return globalThis.navigator?.locks ? await navigator.locks.request(key, run) : run();
}

export function reconcileOrder(chain: Chain, owner: Owner, logId: string, manual = false) {
    const key = lockKey(owner, logId);
    const pending = active.get(key);
    if (pending) return pending;
    const run = async () => {
        const entry = readLog(owner.script).find(e => e.id === logId);
        if (!entry?.post || !entry.txid || !PENDING.includes(entry.status)) return;
        try {
            const listed = await reconcile(chain, owner, entry as Listing, manual);
            if (listed) updateLog(owner.script, logId, { status: "confirmed", error: undefined, post: undefined, autoList: undefined });
            return listed;
        } catch (error) {
            const latest = readLog(owner.script).find(e => e.id === logId);
            if (latest?.post && PENDING.includes(latest.status)) {
                const retry = !(error instanceof ListingBlocked) && (!(error instanceof ApiError)
                    || error.status === 0 || error.status >= 500 || error.status === 429 || error.code === "funding");
                const closed = error instanceof ListingClosed || (error instanceof ApiError && ["market-closed", "expiry"].includes(error.code));
                updateLog(owner.script, logId, {
                    error: errMsg(error), ...(!retry && { status: "unregistered", autoList: false }), ...(closed && { returnOnly: true }),
                });
            }
            throw error;
        }
    };
    const task = locked(key, run).finally(() => active.delete(key));
    active.set(key, task);
    return task;
}

export async function returnUnlistedOrder(chain: Chain, session: Session, logId: string) {
    const key = lockKey(session, logId);
    return locked(key, async () => {
        const entry = readLog(session.script).find(e => e.id === logId);
        if (!entry?.post || !entry.txid || entry.returnTxid || entry.autoList || entry.status !== "unregistered") {
            throw new Error("This order is no longer awaiting a manual decision. Refresh Portfolio.");
        }
        const { known, parsed, coin } = await inspect(chain, session, entry as Listing);
        if (known) throw new Error("The order was listed. Check Open orders before cancelling.");
        requireOriginal(coin);
        return cancelOffer({
            ...chain.ctx,
            beforeSubmit: ({ txid }) => {
                const current = readLog(session.script).find(e => e.id === logId);
                if (current?.status !== "unregistered" || current.returnTxid || current.txid !== entry.txid || current.autoList) {
                    throw new Error("The order changed while you were cancelling it. Refresh Portfolio.");
                }
                updateLog(session.script, logId, { returnTxid: txid, error: undefined });
            },
        }, session.party, { coin, terms: parsed });
    });
}
