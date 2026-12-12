import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CARRIER_SATS } from "../../core/actions.js";
import { MarketActions } from "../MarketActions.js";
import { ManualClaims } from "../ManualClaims.js";
import { pausedClaim, pendingClaim, setClaimPaused } from "../claimRecovery.js";
import { walletClaim } from "../walletClaim.js";
import type { CoinJson, MarketJson, OfferJson, TradeJson } from "../../shared/api.js";
import { api, ApiError, enc, useLive } from "../api.js";
import { canEnablePayout, confirmPending, logged, payoutReview, sleep, withdrawBox, type Holdings, type Session } from "../chain.js";
import { retrySignedResults, signedResult } from "../resolution.js";
import { readDraft } from "../creation.js";
import { useApp } from "../ctx.js";
import { PageTitle, WalletGate } from "../Flow.js";
import { reconcileOrder, returnUnlistedOrder } from "../orderListing.js";
import { PayoutSetup } from "../PayoutSetup.js";
import { PayoutProgress } from "../PayoutProgress.js";
import { payoutProjection } from "../payoutProjection.js";
import { PayoutReceipts } from "../PayoutReceipts.js";
import { ReturnedOrders } from "../ReturnedOrders.js";
import { canTradeMarket } from "../marketStatus.js";
import { btc, errMsg, fromUnix, n, pct, sats, short } from "../format.js";
import { PENDING, updateLog, useLog, type LogEntry } from "../txlog.js";
import { ActionStatus, ErrorBox, Link, Loading, Panel, StatusBadge, Time, Txid, useAction, useAsync, useNow, useReviewTarget } from "../ui.js";
import { usePayoutBoxes } from "../usePayoutBoxes.js";
import { verifiedTerms } from "../verify.js";
import { CancelButton } from "./Trade.js";
import "../account.css";

type Page = { markets: MarketJson[]; next: string | null };
const FAUCET_SATS = 100_000n;

export function Balances() {
    const { config, holdings, holdingsError, refreshHoldings } = useApp();
    const b = holdings?.balance;
    return (
        <Panel title="Balance" className={`account-balance${config.devFaucet ? " has-faucet" : ""}`} actions={<button type="button" className="btn small" onClick={() => void refreshHoldings()}>Refresh</button>}>
            <div className="account-balance-detail">
                {!b ? (holdingsError ? <ErrorBox error={holdingsError} onRetry={() => void refreshHoldings()} /> : <Loading what="balance" />) : (
                    <>
                        <div className="account-balance-amount">
                            <span className="muted small">Available</span>
                            <p><strong className="num balance">{n(b.available)}</strong> <span>sats</span></p>
                            <span className="muted small">{btc(b.available)}</span>
                        </div>
                        {!!b.availableAssets?.length && <p className="muted small">The wallet also reserves {sats(CARRIER_SATS)} while it holds shares or other tokens.</p>}
                        {b.recoverable > 0 && <p className="account-inline-note">You also have {sats(b.recoverable)} in expired coins. They require recovery before you can spend them.</p>}
                        {holdingsError && <p className="error-text small">Showing your last balance. Refresh failed. {holdingsError}</p>}
                        {!config.devFaucet && b.available === 0 && <p className="muted small">Send sats to the Arkade address on your <Link to="/wallet">Wallet</Link> page.</p>}
                    </>
                )}
            </div>
            {config.devFaucet && <Faucet />}
        </Panel>
    );
}

function Faucet() {
    const { session, refreshHoldings } = useApp();
    const act = useAction();
    if (!session) return null;
    const get = () => act.run(async (step) => {
        step("Requesting test sats");
        const r = await api<{ txid: string }>("/api/dev/faucet", { body: { address: session.address, amountSats: FAUCET_SATS.toString() } })
            .catch((e: unknown) => { throw new Error(`Faucet failed: ${errMsg(e)}`); });
        step("Refreshing your balance");
        await sleep(1500);
        await refreshHoldings();
        return <>{sats(FAUCET_SATS)} sent to this wallet. <Txid txid={r.txid} /></>;
    });
    return (
        <div className="account-faucet">
            <div className="account-choice">
                <div><h3>Test faucet</h3><p>Receive {sats(FAUCET_SATS)} for test trades.</p></div>
                <button type="button" className="btn" disabled={act.busy} onClick={() => void get()}>Get test sats</button>
            </div>
            <ActionStatus s={act} />
        </div>
    );
}

/** Every listed market by id, patched in place by live events. */
export function useMarketIndex() {
    const [index, setIndex] = useState<Map<string, MarketJson> | null>(null);
    const [error, setError] = useState<unknown>(null);
    const load = useCallback(async () => {
        try {
            const all = new Map<string, MarketJson>();
            let cursor: string | null = null;
            for (let i = 0; i < 20; i++) {
                const page: Page = await api<Page>(`/api/markets?limit=100${cursor ? `&cursor=${enc(cursor)}` : ""}`);
                for (const m of page.markets) all.set(m.id, m);
                cursor = page.next;
                if (!cursor) break;
            }
            setIndex(all);
            setError(cursor ? new Error("Only the first 2,000 listed markets are shown.") : null);
        } catch (e) {
            setError(e);
        }
    }, []);
    useEffect(() => void load(), [load]);
    const refresh = useCallback((id: string) => {
        api<MarketJson>(`/api/markets/${enc(id)}`).then((m) => {
            if (m.id === id) setIndex(prev => prev && new Map(prev).set(id, m));
        }, error => {
            if (error instanceof ApiError && error.status === 404 && error.code === "market") {
                setIndex(prev => {
                    if (!prev?.has(id)) return prev;
                    const next = new Map(prev);
                    next.delete(id);
                    return next;
                });
            }
        });
    }, []);
    useLive((change) => {
        if (change === "all") return void load();
        for (const id of change) refresh(id);
    });
    return { index, error, reload: load, refresh };
}

export function ClaimsTable({ index, holdings }: { index: Map<string, MarketJson>; holdings: Holdings }) {
    const now = useNow(1000);
    const { session } = useApp();
    const claimsInProgress = new Set(useLog(session?.script).filter(pendingClaim).map(e => e.marketId));
    const byAsset = new Map<string, { m: MarketJson; o: "yes" | "no" }>();
    for (const m of index.values()) {
        if (!m.terms) continue;
        byAsset.set(m.terms.assets.yes, { m, o: "yes" });
        byAsset.set(m.terms.assets.no, { m, o: "no" });
    }
    const rows: { m: MarketJson; o: "yes" | "no"; qty: bigint }[] = [];
    const other: [string, bigint][] = [];
    for (const [assetId, qty] of holdings.assets) {
        const hit = byAsset.get(assetId);
        if (hit) rows.push({ ...hit, qty });
        else other.push([assetId, qty]);
    }
    if (rows.length === 0 && other.length === 0) return (
        <EmptyState title="No shares in this wallet" action={<Link className="btn small" to="/markets">Browse markets</Link>}>
            Shares you hold directly in your wallet appear here.
        </EmptyState>
    );
    return (
        <>
            {rows.length > 0 && (
                <div className="table-wrap">
                    <table className="data stacked">
                        <thead>
                            <tr><th scope="col">Market</th><th scope="col">Outcome</th><th scope="col" className="num">Shares</th><th scope="col" className="num">Best bid / share</th><th scope="col" className="num">Payout or estimate</th><th scope="col">Status</th></tr>
                        </thead>
                        <tbody>
                            {rows.map(({ m, o, qty }) => {
                                const trading = canTradeMarket(m, now);
                                const bid = trading ? m.book[o].bid : null;
                                const unit = m.terms!.unitSats;
                                const claim = walletClaim(m, holdings.assets);
                                const combined = claim && claim.yes > 0n && claim.no > 0n;
                                if (combined && o === "no") return null;
                                return (
                                    <tr key={`${m.id}:${o}`}>
                                        <td data-label="Market"><Link to={`/markets/${enc(m.id)}`}>{m.question}</Link></td>
                                        <td data-label="Outcome">{combined ? <>{n(claim.yes)} {m.outcomes[0]} · {n(claim.no)} {m.outcomes[1]}</> : m.outcomes[o === "yes" ? 0 : 1]}</td>
                                        <td data-label="Shares" className="num">{n(combined ? claim.yes + claim.no : qty)}</td>
                                        <td data-label="Best bid / share" className="num">{bid ? `${n(bid)} sats (${pct(bid, unit)})` : "—"}</td>
                                        <td data-label="Payout or estimate" className="num">
                                            {claim && claimsInProgress.has(m.id) ? <Link to="/portfolio?review=pending">Claim verification pending</Link>
                                                : claim ? <Link to={`/markets/${enc(m.id)}?review=payout`}>{claim.payout > 0n ? "Review " + sats(claim.payout) : "0 sats payout"}</Link>
                                                : m.vault.phase === "resolved" ? "Payout unavailable" : bid ? `Est. ${sats(qty * BigInt(bid))}` : trading ? "No bids" : "Awaiting result"}
                                        </td>
                                        <td data-label="Status"><StatusBadge m={m} /></td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
            {rows.some(({ m, o }) => canTradeMarket(m, now) && m.book[o].bid) && (
                <p className="muted small">Cash-out estimates use the highest bid. Your actual proceeds depend on how many shares buyers will take.</p>
            )}
            {other.length > 0 && (
                <p className="muted small">Other tokens, not linked to a listed market: {other.map(([id, q]) => `${n(q)} × ${short(id)}`).join(", ")}</p>
            )}
        </>
    );
}

export function Portfolio() {
    const { session } = useApp();
    return (
        <div className="stack account-view account-portfolio">
            <PageTitle eyebrow="Positions and activity" title="Portfolio" art="portfolio">
                {session && <Link to="/wallet" className="btn small">Manage wallet</Link>}
            </PageTitle>
            {session ? <Body session={session} /> : <WalletGate action="view your positions and orders" />}
        </div>
    );
}

function EmptyState({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
    return (
        <div className="account-empty">
            <div><h3>{title}</h3><p>{children}</p></div>
            {action}
        </div>
    );
}

const STATUS_TEXT: Record<LogEntry["status"], string> = {
    signing: "Interrupted before submission",
    submitting: "Submitted · outcome unknown",
    accepted: "Awaiting indexer confirmation",
    confirmed: "Confirmed",
    uncertain: "Submission interrupted · outcome unknown",
    failed: "Failed",
    unregistered: "Funded · listing pending",
    cancelled: "Cancelled · deposit returned",
    dismissed: "Dismissed",
    signed: "Certificate saved · delivery pending",
    delivered: "Certificate delivered",
};

function Body({ session }: { session: Session }) {
    const { config, chain, holdings, holdingsError, refreshHoldings } = useApp();
    const now = useNow(1000);
    const { index, error: indexError, reload: reloadIndex, refresh } = useMarketIndex();
    const server = useAsync(() => api<{ offers: OfferJson[]; trades: TradeJson[] }>(`/api/portfolio?script=${session.script}`), [session.script]);
    useLive(() => server.reload());
    const log = useLog(session.script);
    const [checking, setChecking] = useState(false);
    const running = useRef<Session | null>(null);
    const pendingReview = useReviewTarget("pending");
    const [checkError, setCheckError] = useState("");
    const check = useCallback(async (results = false) => {
        if (!chain || running.current === session) return;
        running.current = session;
        setChecking(true);
        try {
            if (results) await retrySignedResults(chain, session, config);
            if (await confirmPending(chain, session, config)) {
                server.reload();
                void refreshHoldings();
            }
            setCheckError("");
        } catch (error) {
            setCheckError(errMsg(error));
        } finally {
            if (running.current === session) {
                running.current = null;
                setChecking(false);
            }
        }
    }, [chain, session, config, server.reload, refreshHoldings]);
    useEffect(() => {
        void check();
        const t = setInterval(() => void check(), 20_000);
        return () => clearInterval(t);
    }, [check]);

    const pending = log.filter(e => PENDING.includes(e.status) && (e.status !== "signed" || signedResult(e, config)));
    let draft: ReturnType<typeof readDraft> = null;
    let unreadable = false;
    try {
        draft = readDraft(session.script);
    } catch {
        unreadable = true;
    }
    const question = (id: string | null) => id === draft?.marketId ? draft.definition.question : (id && index?.get(id)?.question) || id || "—";
    const openOffers = server.data?.offers.filter((o) => o.status === "open") ?? [];

    return (
        <>
            <Balances />
            {unreadable && <p className="notice warn" role="alert">Your unfinished market could not be opened. Keep this browser’s wallet data for recovery.</p>}
            {draft && (
                <Panel title="Unfinished market">
                    <div className="account-choice">
                        <div>
                            <h3>{draft.definition.question}</h3>
                            <p>{draft.pending ? "Check the original transaction before continuing."
                                : draft.vaultTxid ? "Vault funded. Check whether your market was published."
                                : draft.genesisTxid ? "Shares issued. Review the deposit before funding your market."
                                : "Your market definition is saved in this browser."}</p>
                        </div>
                        <Link className="btn small primary" to="/create">Continue market setup</Link>
                    </div>
                </Panel>
            )}
            {!!indexError && index && <div className="account-choice notice warn" role="status">
                <p>Some markets may be missing or out of date. {errMsg(indexError)}</p>
                <button type="button" className="btn small" onClick={() => void reloadIndex()}>Refresh markets</button>
            </div>}
            {index && <MarketActions key={session.script} session={session} index={index} now={now} log={log}
                holdings={holdingsError ? undefined : holdings ?? undefined} refresh={refresh} />}
            <nav className="account-jumps" aria-label="Portfolio sections">
                <a href="#positions">Positions</a>
                <a href="#orders">Orders</a>
                <a href="#activity">Activity{pending.length > 0 && <> <span>{pending.length} pending</span></>}</a>
            </nav>
            <section id="positions" className="stack account-group" aria-labelledby="positions-title" tabIndex={-1}>
                <h2 className="account-section-title" id="positions-title">Positions</h2>
                <Boxes session={session} index={index} deposits={log.filter(e => e.kind === "autopay" && e.status === "confirmed").length} />
                {(!holdings || holdings.assets.size > 0) && (
                    <Panel title="Shares in wallet">
                        {!holdings ? (holdingsError ? <ErrorBox error={holdingsError} onRetry={() => void refreshHoldings()} /> : <Loading what="balances" />)
                            : index ? <ClaimsTable index={index} holdings={holdings} />
                            : indexError ? <ErrorBox error={indexError} onRetry={() => void reloadIndex()} /> : <Loading what="markets" />}
                    </Panel>
                )}
                {holdings && !holdings.assets.size && indexError && !index
                    ? <ErrorBox error={indexError} onRetry={() => void reloadIndex()} /> : null}
            </section>
            <section id="orders" className="stack account-group" aria-labelledby="orders-title" tabIndex={-1}>
                <h2 className="account-section-title" id="orders-title">Orders</h2>
                <Panel title="Open orders">
                    {!!server.error && server.data && <p className="account-inline-note">Could not refresh orders. Showing the last known list.</p>}
                    {server.error && !server.data ? <ErrorBox error={server.error} onRetry={server.reload} /> : !server.data ? <Loading what="orders" />
                        : openOffers.length === 0 ? (
                            <EmptyState title="No open orders">Set a price on a market page and follow your order here until it fills or expires.</EmptyState>
                        ) : (
                            <div className="table-wrap">
                                <table className="data stacked">
                                    <thead><tr><th scope="col">Market</th><th scope="col">Order</th><th scope="col" className="num">Price</th><th scope="col" className="num">Shares left</th><th scope="col">Expires</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Action</span></th></tr></thead>
                                    <tbody>
                                        {openOffers.map((o) => {
                                            const m = index?.get(o.marketId);
                                            const expiresAt = o.terms.expiresAtUnix === "0" ? null : fromUnix(o.terms.expiresAtUnix);
                                            const label = `${o.terms.side === "buy" ? "Bet on" : "Cash out"} ${m ? m.outcomes[o.outcome === "yes" ? 0 : 1] : o.outcome}`;
                                            return (
                                                <tr key={o.id}>
                                                    <td data-label="Market"><Link to={`/markets/${enc(o.marketId)}`}>{question(o.marketId)}</Link></td>
                                                    <td data-label="Order">{label}</td>
                                                    <td data-label="Price" className="num">{sats(o.terms.priceSats)}</td>
                                                    <td data-label="Shares left" className="num">{n(o.remaining)}</td>
                                                    <td data-label="Expires">{expiresAt ? <Time t={expiresAt} now={now} /> : "No expiry"}</td>
                                                    <td data-label="Status">{expiresAt && expiresAt.getTime() <= now ? "Expired · return pending"
                                                        : m && !canTradeMarket(m, now)
                                                        ? <span className="account-order-warning">Still fillable until expiry or cancellation</span>
                                                        : m && (!expiresAt || expiresAt.getTime() > Date.parse(m.closeAt))
                                                        ? <span className="account-order-warning">Can fill after market close</span> : "Open"}</td>
                                                    <td><CancelButton o={o} label={`${label} @ ${o.terms.priceSats}`} onDone={server.reload} /></td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                </Panel>
                {server.data && <ReturnedOrders offers={server.data.offers} markets={index} session={session} />}
                <Panel title="Matched orders">
                    {!server.data ? (server.error ? <ErrorBox error={server.error} onRetry={server.reload} /> : <Loading what="matched orders" />)
                        : server.data.trades.length === 0 ? (
                            <EmptyState title="No matches yet">Filled orders appear here with their price, size and transaction.</EmptyState>
                        ) : (
                            <div className="table-wrap">
                                <table className="data stacked">
                                    <thead><tr><th scope="col">Time</th><th scope="col">Market</th><th scope="col">Your order</th><th scope="col" className="num">Shares</th><th scope="col" className="num">Price</th><th scope="col">Tx</th></tr></thead>
                                    <tbody>
                                        {server.data.trades.map((t, i) => (
                                            <tr key={`${t.txid}:${i}`}>
                                                <td data-label="Time"><Time t={t.at} /></td>
                                                <td data-label="Market"><Link to={`/markets/${enc(t.marketId)}`}>{question(t.marketId)}</Link></td>
                                                <td data-label="Order">{t.makerSide === "sell" ? "cash-out matched" : "bet matched"} ({index?.get(t.marketId)?.outcomes[t.outcome === "yes" ? 0 : 1] ?? t.outcome})</td>
                                                <td data-label="Shares" className="num">{n(t.qty)}</td>
                                                <td data-label="Price" className="num">{sats(t.priceSats)}</td>
                                                <td data-label="Tx"><Txid txid={t.txid} /></td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                </Panel>
            </section>
            <section id="activity" className="stack account-group" aria-labelledby="activity-title" tabIndex={-1}>
                <h2 className="account-section-title" id="activity-title">Activity</h2>
                <Panel title="Pending" focusRef={pendingReview} actions={<button type="button" className="btn small" disabled={checking || !chain} onClick={() => void check(true)}>{checking ? "Checking…" : "Check now"}</button>}>
                    {checkError && <p className="error" role="alert">{checkError}</p>}
                    {pending.length === 0 ? <p className="state">No pending actions in this browser.</p> : (
                        <ul className="plain pending">
                            {pending.map((e) => <PendingItem draftId={draft?.marketId} key={e.id} e={e} session={session} question={question(e.marketId)} onListed={server.reload} checking={checking} />)}
                        </ul>
                    )}
                </Panel>
                <ManualClaims session={session} log={log} index={index} />
                <Panel title="Activity (this browser)">
                    <History draftId={draft?.marketId} log={log.filter(e => e.status !== "dismissed" || pausedClaim(e))} question={question}
                        resume={e => { if (setClaimPaused(session.script, e, false)) void check(); }} />
                </Panel>
            </section>
        </>
    );
}

function Boxes({ session, index, deposits }: { session: Session; index: Map<string, MarketJson> | null; deposits: number }) {
    const { holdings, config } = useApp();
    const candidates = holdings ? Array.from(index?.values() ?? []).filter(m => canEnablePayout(m, config) && payoutReview(holdings.assets, m)) : [];
    const boxes = usePayoutBoxes(session, { index, deposits });
    const rows = (boxes.data ?? []).flatMap((b) => b.coins.map((c) => ({ b, c, m: index?.get(b.marketId) })));
    const history = (boxes.data ?? []).filter(b => b.status === "claimed" || index?.get(b.marketId)?.vault.phase === "resolved");
    return (
        <Panel title="Automatic payouts">
            {candidates.map(m => <PayoutSetup key={m.id} market={m} showMarket onChange={boxes.reload} />)}
            {!!boxes.error && boxes.data && <p className="account-inline-note">Could not refresh automatic payouts. Showing the last known status.</p>}
            {!boxes.data ? (boxes.error ? <ErrorBox error={boxes.error} onRetry={boxes.reload} /> : <Loading what="automatic payouts" />)
                : rows.length === 0 && history.length === 0 && !candidates.length ? (
                    <EmptyState title="No automatic payouts yet">{config.autoClaim
                        ? "Choose “Get paid automatically” when placing a bet, or set it up here later for eligible shares in your wallet."
                        : "Automatic payout setup is unavailable. Collect winnings from each market after settlement."}</EmptyState>
                ) : rows.length > 0 && (
                    <div className="table-wrap">
                        <table className="data stacked payout-active">
                            <thead><tr><th scope="col">Market</th><th scope="col">Shares</th><th scope="col">Wallet return</th><th scope="col"><span className="sr-only">Action</span></th></tr></thead>
                            <tbody>
                                {rows.map(({ b, c, m }) => {
                                    const estimate = m && payoutProjection(m, [c]);
                                    return (
                                        <tr key={c.txid + ":" + c.vout}>
                                            <td data-label="Market"><Link to={"/markets/" + enc(b.marketId)}>{m?.question ?? b.marketId}</Link></td>
                                            <td>{estimate && m
                                                ? n(estimate.yes) + " " + m.outcomes[0] + ", " + n(estimate.no) + " " + m.outcomes[1]
                                                : c.assets.map(a => a.amount + " × " + short(a.assetId)).join(", ")}</td>
                                            <td>{estimate ? <PayoutProgress estimate={estimate} /> : "Payout details unavailable"}</td>
                                            <td>{m && b.status === "watching" && <WithdrawButton session={session} m={m} coin={c} onDone={boxes.reload} />}</td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            {history.length > 0 && (
                <ul className="plain account-history-summary">
                    {history.map(b => {
                        const market = index?.get(b.marketId);
                        return <li key={b.script}>
                            {market?.vault.phase === "resolved" && market.vault.outcome
                                ? <PayoutReceipts box={b} session={session} market={market} />
                                : <Link to={`/markets/${enc(b.marketId)}`}>View market for payout details</Link>}
                        </li>;
                    })}
                </ul>
            )}
        </Panel>
    );
}

function WithdrawButton({ session, m, coin, onDone }: { session: Session; m: MarketJson; coin: CoinJson; onDone(): void }) {
    const { chain, config, refreshHoldings } = useApp();
    const act = useAction();
    const now = useNow(1000);
    if (!chain) return null;
    const trading = canTradeMarket(m, now);
    const withdraw = () => act.run(async (step) => {
        step("Verifying the market against the Arkade indexer");
        const terms = await verifiedTerms(chain, config, m);
        step("Withdrawing to your wallet");
        const r = await logged(chain, session, { kind: "withdraw", label: `Withdraw from automatic payout: ${m.question.slice(0, 60)}`, marketId: m.id },
            (ctx) => withdrawBox(ctx, session, terms, coin));
        onDone();
        void refreshHoldings();
        return <>Moved to your wallet. <Txid txid={r.txid} /></>;
    });
    const button = <button type="button" className="btn small" disabled={act.busy} onClick={() => void withdraw()}>
        {act.busy ? "Withdrawing…" : trading ? "Withdraw to cash out" : "Withdraw to wallet"}
    </button>;
    return (
        <>
            {trading ? button : <details className="payout-withdraw">
                <summary>Manage payout</summary>
                <p>Withdrawing stops automatic payout for these shares. Collect any winnings yourself on the market page.</p>
                {button}
            </details>}
            <ActionStatus s={act} />
        </>
    );
}

function PendingItem({ e, session, question, onListed, checking, draftId }: {
    draftId?: string;
    e: LogEntry; session: Session; question: string; onListed(): void; checking: boolean;
}) {
    const { chain, refreshHoldings } = useApp();
    const act = useAction();
    const listing = e.kind === "post" && !!e.post;
    const deposit = e.kind === "autopay" && !!e.txid;
    const claim = e.kind === "redeem" && !!e.txid;
    const status = claim ? "Verifying payout" : e.returnTxid ? "Checking the return to this wallet" : e.autoList ? "Checking your order"
        : listing ? "Order not listed" : STATUS_TEXT[e.status];
    const instruction = e.autoList ? "Portfolio will retry the original listing automatically. No new deposit is needed."
        : e.returnOnly ? "Cancel to return the deposit and any shares to this wallet."
        : "Retry the original listing or cancel to return the deposit and any shares to this wallet.";
    const retry = () => act.run(async step => {
        if (!chain) return null;
        step("Checking your original deposit");
        if (await reconcileOrder(chain, session, e.id, true)) onListed();
        return null;
    });
    const cancel = () => act.run(async step => {
        if (!chain) return null;
        step("Checking the deposit and returning it to this wallet");
        await returnUnlistedOrder(chain, session, e.id);
        await reconcileOrder(chain, session, e.id);
        await refreshHoldings();
        return null;
    });
    const dismiss = () => act.run(async () => {
        updateLog(session.script, e.id, { status: "dismissed" });
        return null;
    });
    return (
        <li className={listing ? "pending-order" : undefined}>
            <div><strong>{e.label}</strong> <span className="muted">· <Time t={e.at} /></span></div>
            {e.marketId && <Link to={draftId === e.marketId ? "/create" : "/markets/" + enc(e.marketId)}>{question}</Link>}
            <div className="small"><strong>{status}</strong>{e.txid && <> · <Txid txid={e.txid} /></>}</div>
            {e.error && !act.error && <p className="muted small">{e.error}</p>}
            {e.returnTxid ? <p className="small">Return transaction <Txid txid={e.returnTxid} /></p> : listing && <p>{instruction}</p>}
            {deposit && <p>Checking that your shares and deposit reached automatic payout. No additional transfer is needed.</p>}
            {claim && <p>Checking the original claim against the vault and your wallet. Portfolio retries automatically while open.</p>}
            {e.status === "signed" && <p>Delivery retries while this wallet is open. Open the market to review your signed result.</p>}
            {claim && e.status !== "accepted" && <details className="payout-withdraw">
                <summary>Manage verification</summary>
                <p>Only pause if you know the claim failed. Pausing allows another collection attempt and cannot cancel the original transaction. Resume checks from Activity.</p>
                <button type="button" className="btn small ghost" disabled={checking || act.busy}
                    onClick={() => void act.run(async () => { setClaimPaused(session.script, e, true); return null; })}>Pause checks</button>
            </details>}
            {!claim && !e.returnTxid && !deposit && e.status !== "signed" && <div className="row-actions">
                {listing ? <>
                    {!e.returnOnly && <button type="button" className="btn small" disabled={!chain || checking || act.busy} onClick={() => void retry()}>Retry listing</button>}
                    {!e.autoList && <button type="button" className={e.returnOnly ? "btn small primary" : "btn small ghost"} disabled={!chain || checking || act.busy} onClick={() => void cancel()}>Cancel and return deposit</button>}
                </> : <button type="button" className="btn small ghost" disabled={act.busy} onClick={() => void dismiss()}>Dismiss</button>}
            </div>}
            <ActionStatus s={act} />
        </li>
    );
}

function History({ log, question, draftId, resume }: { draftId?: string; log: LogEntry[]; question: (id: string | null) => string; resume(e: LogEntry): void }) {
    if (log.length === 0) return (
        <EmptyState title="No activity in this browser">Bets, listings and manual payouts made here will appear in this history.</EmptyState>
    );
    return (
        <div className="table-wrap">
            <table className="data stacked">
                <thead><tr><th scope="col">Time</th><th scope="col">Action</th><th scope="col">Market</th><th scope="col" className="num">Shares</th><th scope="col" className="num">Sats</th><th scope="col">Status</th><th scope="col">Tx</th></tr></thead>
                <tbody>
                    {log.map((e) => (
                        <tr key={e.id}>
                            <td data-label="Time"><Time t={e.at} /></td>
                            <td data-label="Action">{e.label}</td>
                            <td data-label="Market">{e.marketId ? <Link to={draftId === e.marketId ? "/create" : "/markets/" + enc(e.marketId)}>{question(e.marketId)}</Link> : "—"}</td>
                            <td data-label="Shares" className="num">{e.qty ? n(e.qty) : "—"}</td>
                            <td data-label="Sats" className="num">{e.sats ? n(e.sats) : "—"}</td>
                            <td data-label="Status">{pausedClaim(e) ? <>
                                Checks paused <button type="button" className="btn small" onClick={() => resume(e)}>Resume checks</button>
                            </> : STATUS_TEXT[e.status]}</td>
                            <td data-label="Tx">{e.txid ? <Txid txid={e.txid} /> : "—"}{e.returnTxid && <div>Return <Txid txid={e.returnTxid} /></div>}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
