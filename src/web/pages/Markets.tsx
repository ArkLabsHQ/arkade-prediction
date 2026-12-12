import { useCallback, useEffect, useRef, useState } from "react";
import type { MarketJson } from "../../shared/api.js";
import { SECTIONS, type Section } from "../../shared/sections.js";
import { api, enc, useLive } from "../api.js";
import { useApp } from "../ctx.js";
import { isTest, n, pct, providerName, refPct, safeHref, sectionFor, short, unavailableReason, when } from "../format.js";
import { ErrorBox, Link, PixBar, Time, replaceSearch, useNow, useSearch } from "../ui.js";

import { Bookmark, SaveMarket, useSavedMarkets } from "../SavedMarkets.js";
import { MarketSkyline } from "../MarketSkyline.js";
import { boardPrice, compareMarkets, liveWindow, marketView } from "../board.js";
import { canTradeMarket, marketPayout, marketTimelineState } from "../marketStatus.js";
import { Racer } from "../SprintTrack.js";

type Page = { markets: MarketJson[]; next: string | null };
const DAY = 86_400_000;
const VIEWS = [["all", "All markets"], ["open", "Open"], ["waiting", "Pending"], ["results", "Results"]] as const;
const QUICK = [["live", "Live now"], ["soon", "Closing soon"], ["new", "New"]] as const;
type Quick = (typeof QUICK)[number][0];

const QUICK_TEST: Record<Quick, (m: MarketJson, now: number) => boolean> = {
    live: liveWindow,
    soon: (m, now) => canTradeMarket(m, now) && Date.parse(m.closeAt) - now < DAY,
    new: (m, now) => now - Date.parse(m.createdAt) < DAY,
};
const isSprint = (m: MarketJson) => m.category === "Demo" && m.oracle.policy === "dev-oracle" && m.question === "Who wins the Arkade sprint?";

export function Markets() {
    const { config } = useApp();
    const query = new URLSearchParams(useSearch());
    const saved = useSavedMarkets(config);
    const savedOnly = query.get("saved") === "1";
    const savedFilter = useRef<HTMLButtonElement>(null);
    const view = VIEWS.find(([id]) => id === query.get("v"))?.[0] ?? "all";
    const quick = QUICK.find(([k]) => k === query.get("f"))?.[0] ?? null;
    const section = SECTIONS.find((s) => s === query.get("s")) ?? null;
    const q = query.get("q") ?? "";
    const [all, setAll] = useState<MarketJson[] | null>(null);
    const [error, setError] = useState<unknown>(null);
    const now = useNow(5000);

    const setParam = (k: string, v: string | null) => {
        const p = new URLSearchParams(query);
        if (v) p.set(k, v);
        else p.delete(k);
        if (k === "v") p.delete("f");
        const qs = p.toString();
        replaceSearch(qs ? "/markets?" + qs : "/markets");
    };

    // Sections, counts and quick filters need the whole board, so page through it once and filter here.
    // ponytail: client-side paging caps at 2,000 markets; add a server section filter if the board outgrows it.
    const load = useCallback(async () => {
        setError(null);
        try {
            const out: MarketJson[] = [];
            let cursor: string | null = null;
            for (let i = 0; i < 10; i++) {
                const r: Page = await api<Page>(`/api/markets?limit=200${cursor ? `&cursor=${enc(cursor)}` : ""}`);
                out.push(...r.markets);
                if (!(cursor = r.next)) break;
            }
            setAll(out);
        } catch (e) {
            setError(e);
        }
    }, []);
    useEffect(() => void load(), [load]);

    useLive((change) => {
        if (change === "all") return void load();
        for (const id of change) {
            api<MarketJson>(`/api/markets/${enc(id)}`).then((m) => setAll((prev) => {
                if (!prev) return prev;
                if (m.status === "hidden") return prev.filter(x => x.id !== m.id);
                if (prev.some((x) => x.id === m.id)) return prev.map((x) => (x.id === m.id ? m : x));
                return [m, ...prev];
            }), () => undefined);
        }
    });

    const needle = q.trim().toLowerCase();
    const listed = (all ?? []).filter(m => m.status !== "hidden");
    const available = savedOnly ? listed.filter(m => saved.ids.has(m.id)) : listed;
    const unlisted = new Set(savedOnly && all ? saved.ids : []);
    if (unlisted.size) for (const m of available) unlisted.delete(m.id);
    const searched = available.filter(m => !needle ||
        [m.question, m.category, m.source?.event?.title, providerName(m), sectionFor(m), ...m.outcomes].some(t => t?.toLowerCase().includes(needle)));
    const base = searched.filter(m => view === "all" || marketView(m, now) === view);
    const quickOk = (m: MarketJson) => !quick || QUICK_TEST[quick](m, now);
    const sectionCounts = new Map<Section, number>();
    for (const m of base) if (quickOk(m)) sectionCounts.set(sectionFor(m), (sectionCounts.get(sectionFor(m)) ?? 0) + 1);
    const inSection = base.filter(m => !section || sectionFor(m) === section);
    const shown = inSection.filter(quickOk).sort((a, b) => compareMarkets(a, b, now));
    const sprints = shown.filter(m => isSprint(m) && marketView(m, now) === "results");
    const archive = new Set(savedOnly ? [] : sprints.slice(1));
    const visible = shown.filter(m => !archive.has(m));
    const open = listed.filter(m => canTradeMarket(m, now));
    const volume = listed.reduce((total, m) => total + BigInt(m.stats.volumeSats), 0n);
    const locked = listed.reduce((total, m) => total + BigInt(m.stats.collateralSats), 0n);
    const filtered = !!(needle || quick || section || view !== "all");
    const emptySaved = savedOnly && saved.ids.size === 0;
    const clearFilters = () => replaceSearch(savedOnly ? "/markets?saved=1" : "/markets");
    const demo = !config.admin && !!config.demoOracleKey && config.devFaucet && config.network === "regtest";
    return (
        <div className="stack board">
            <section className="board-head">
                <MarketSkyline/>
                <div className="board-copy">
                    <div className="board-kicker">Arkade · {config.network}</div>
                    <h1>Prediction markets</h1>
                    <p>Pick a side. Each winning share pays {n(config.unitSats)} {config.testNetwork ? "test sats" : "sats"}.</p>
                    <div className="row-actions">
                        <Link className="btn primary" to="/create">Create a market</Link>
                        {demo && <Link className="btn board-race" to="/demo">Try the race <span aria-hidden="true">↗</span></Link>}
                    </div>
                </div>
            </section>
            <dl className="board-totals">
                <div><dt>Open markets</dt><dd>{all ? n(open.length) : "—"}</dd></div>
                <div><dt>Sats traded</dt><dd>{all ? n(volume) : "—"}</dd></div>
                <div><dt>Sats in vaults</dt><dd>{all ? n(locked) : "—"}</dd></div>
            </dl>
            <form className="toolbar board-bar" role="search" onSubmit={e => e.preventDefault()}>
                <div className="board-views" role="group" aria-label="Market status">
                    {VIEWS.map(([v,l]) => <button key={v} type="button" className="tab" aria-label={l} aria-pressed={view === v}
                        onClick={() => setParam("v", v === "all" ? null : v)}>{v === "all" ? <span>All<span className="all-label"> markets</span></span> : l}</button>)}
                </div>
                <button type="button" className="tab saved-filter" ref={savedFilter} aria-pressed={savedOnly}
                    aria-label="Saved markets" title="Saved markets in this browser" onClick={() => setParam("saved", savedOnly ? null : "1")}>
                    <Bookmark /><span className="saved-label">Saved</span>{saved.ids.size > 0 && <span className="count">{n(saved.ids.size)}</span>}
                </button>
                <label className="search"><span className="sr-only">Search</span>
                    <input type="search" maxLength={100} value={q} onChange={e => setParam("q", e.target.value)} placeholder="Search markets" />
                </label>
                <label className="board-filter"><span className="sr-only">Filter by time</span>
                    <select value={quick ?? ""} onChange={e => setParam("f",e.target.value)}>
                        <option value="">Any time</option>
                        {QUICK.map(([k,l]) => <option key={k} value={k}>{l} ({inSection.filter(m => QUICK_TEST[k](m,now)).length})</option>)}
                    </select>
                </label>
            </form>
            {(sectionCounts.size > 1 || section) &&
            <nav className="rail" aria-label="Sections">
                <div className="rail-row">
                    {[null, ...SECTIONS].filter((s) => !s || s === section || sectionCounts.has(s)).map((s) => (
                        <button key={s ?? "all"} type="button" className="tab" aria-pressed={section === s} onClick={() => setParam("s", s)}>
                            {s ?? "All"} <span className="count">{s ? sectionCounts.get(s) ?? 0 : [...sectionCounts.values()].reduce((a, b) => a + b, 0)}</span>
                        </button>
                    ))}
                </div>
            </nav>}
            {saved.error && <p className="notice warn" role="alert">{saved.error}</p>}
            {savedOnly && all && !emptySaved && <p className="saved-summary" role="status">
                {filtered ? `Showing ${n(shown.length)} of ${n(saved.ids.size)} saved markets`
                    : n(saved.ids.size) + (saved.ids.size === 1 ? " market" : " markets") + " saved in this browser"}
                {filtered && shown.length > 0 && <button className="linklike" type="button" onClick={clearFilters}>Clear filters</button>}
            </p>}
            {error ? <ErrorBox error={error} onRetry={() => void load()} /> : null}
            {!all && !error && <div className="grid">{[0, 1, 2, 3, 4, 5].map(k => <div key={k} className="skeleton" />)}</div>}
            {all && emptySaved && (
                <section className="board-empty">
                    <Bookmark />
                    <h2>{saved.error ? "Couldn’t load saved markets" : "No saved markets yet"}</h2>
                    <p>Select the bookmark on a market to follow it in this browser. You don’t need a wallet.</p>
                    <button type="button" className="btn" onClick={() => replaceSearch("/markets")}>Browse markets</button>
                </section>
            )}
            {all && !emptySaved && shown.length === 0 && (filtered || !savedOnly) && (
                <section className="board-empty">
                    <h2>{filtered ? "No matching markets" : "No markets yet"}</h2>
                    <p>{filtered ? "Try another search or clear the filters." : "Create the first market and choose how the result will be decided."}</p>
                    {filtered ? <button type="button" className="btn" onClick={clearFilters}>Clear filters</button>
                        : <Link className="btn" to="/create">Create a market</Link>}
                </section>
            )}
            {visible.length > 0 && (
                <section className="grid" aria-label="Market listings">
                    {visible.map((m, i) => <Card key={m.id} m={m} now={now} i={i} saved={saved} savedOnly={savedOnly}
                        onRemove={() => savedFilter.current?.focus()} />)}
                </section>
            )}
            {unlisted.size > 0 && <section className="saved-unlisted">
                <h2>Outside the current listings</h2>
                <p>These markets may be older or unavailable. Try opening one directly.</p>
                {[...unlisted].map(id => <div key={id}>
                    <Link to={"/markets/" + id}>Market {short(id)}</Link>
                    <button type="button" className="btn small" onClick={() => saved.setSaved(id, false)}>Remove</button>
                </div>)}
            </section>}
            {archive.size > 0 && <details className="board-archive">
                <summary>Earlier sprint results <span className="count">{archive.size}</span></summary>
                {sprints.slice(1).map(m => <Link key={m.id} to={"/markets/" + enc(m.id)}>
                    <time dateTime={m.closeAt}>{when(m.closeAt)}</time>
                    <strong>{m.vault.outcome === "invalid" ? "Split payout" : m.outcomes[m.vault.outcome === "yes" ? 0 : 1] + " won"}</strong>
                    <span aria-hidden="true">↗</span>
                </Link>)}
            </details>}
        </div>
    );
}

function Card({ m, now, i, saved, savedOnly, onRemove }: {
    m: MarketJson; now: number; i: number; saved: ReturnType<typeof useSavedMarkets>; savedOnly: boolean; onRemove(): void;
}) {
    const reason = unavailableReason(m);
    const prices = [boardPrice(m, 0), boardPrice(m, 1)] as const;
    const tradable = canTradeMarket(m, now);
    const result = marketPayout(m);
    const status = marketTimelineState(m, now);
    const href = `/markets/${enc(m.id)}`;
    const img = safeHref(m.source?.image)?.startsWith("https://") ? m.source!.image! : undefined;
    const live = liveWindow(m, now);
    const closeIn = Date.parse(m.closeAt) - now;
    const closed = status.step === "result" || status.step === "payouts";
    const provider = providerName(m);
    return (
        <article className="card" style={{ ["--i" as string]: Math.min(i, 12) }}>
            <div className="card-meta">
                <span className="sect-chip">{isSprint(m) ? "Sprint" : sectionFor(m)}</span>
                <span className={`src p-${m.source?.provider ?? "custom"}`}>{provider ?? "Custom"}</span>
                {tradable ? <span className="live-tag">{live ? "Live" : "Open"}</span> : <span className="badge">{result ? "Resolved" : status.title}</span>}
                {Number.isFinite(closeIn) && <span className={`cd${tradable && closeIn < 3_600_000 ? " soon" : ""}`}>
                    {closeIn <= 0 ? <>Closed <Time t={m.closeAt} now={now} /></> : closed ? "Closed"
                        : <>{live ? "Ends" : "Closes"} <Time t={m.closeAt} now={now} /></>}
                </span>}
            </div>
            <div className="card-top">
                {img && <img className="thumb" src={img} alt="" loading="lazy" referrerPolicy="no-referrer" />}
                <div className="qwrap">
                    {m.source?.event && m.source.event.title !== m.question && <div className="event">{m.source.event.title}</div>}
                    <Link to={href} className="q">{m.question}</Link>
                    {savedOnly && isSprint(m) && Number.isFinite(closeIn) && <time className="saved-round" dateTime={m.closeAt}>{when(m.closeAt)}</time>}
                </div>
                <SaveMarket market={m} saved={saved} compact onRemove={savedOnly ? onRemove : undefined} />
            </div>
            {(isTest(m) || m.oracle.policy === "dev-oracle") && (
                <div className="tags">
                    {m.category && isTest(m) && <span className="badge dev">{m.category}</span>}
                    {m.oracle.policy === "dev-oracle" && <span className="badge dev">dev oracle</span>}
                </div>
            )}
            {reason && <div className="reason">{reason}</div>}
            {result ? <div className="board-payout">
                {(["yes","no"] as const).map((side, k) => <div key={side} className={side} data-paid={result[side] > 0n}>
                    {isSprint(m) && <svg viewBox="0 0 170 57" aria-hidden="true"><Racer team={side}/></svg>}
                    <span>{m.outcomes[k]}</span><strong>{n(result[side])} sats</strong>
                </div>)}
            </div> : tradable ? <>
                <div className="odds">
                    {([0, 1] as const).map(k => <Odd key={k} m={m} k={k} href={href} price={prices[k]} />)}
                </div>
            </> : !reason && <p className="muted small">{status.detail}</p>}
            <div className="foot-line">
                <span>{n(m.stats.volumeSats)} sats traded · {m.stats.trades} {m.stats.trades === 1 ? "trade" : "trades"}</span>
                {result && <span>Payout per share</span>}
                {tradable && prices.some(q => q.reference !== null) && <span title={`${provider ?? "Source"} odds, for reference only`}>{provider ?? "Source"} reference</span>}
            </div>
        </article>
    );
}

function Odd({ m, k, href, price }: { m: MarketJson; k: 0 | 1; href: string; price: ReturnType<typeof boardPrice> }) {
    const o = k === 0 ? "yes" : "no";
    const label = m.outcomes[k];
    const { ask, reference, fraction } = price;
    const odds = ask ? pct(ask, m.terms!.unitSats) : reference ? refPct(reference) : "—";
    const sub = ask ? `${n(ask)} sats` : reference ? "Source only" : "No offers";
    const desc = ask ? `${label}: bet at ${n(ask)} sats, ${odds} of payout` : `${label}: no offers${reference ? ", source odds " + odds : ""}`;
    return (
        <Link to={m.status === "open" ? `${href}?o=${o}` : href} className={`odd ${k === 0 ? "a" : "b"}${ask ? "" : " dry"}`} label={desc}>
            <span className="lbl">{label}</span>
            <span className="price">{odds}</span>
            <span className="sub">{sub}</span>
            <PixBar p={fraction} />
        </Link>
    );
}
