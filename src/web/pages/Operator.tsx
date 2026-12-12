import { useRef, useState } from "react";
import { ApiError, api, enc, useLive } from "../api.js";
import { PageTitle } from "../Flow.js";
import { count, duration, n, sats, short } from "../format.js";
import { ActionStatus, ErrorBox, Link, Loading, Panel, Time, useAction, useAsync, useNow } from "../ui.js";
import "../operations.css";

type Check = { ok: boolean; detail?: string };
type Failed = { error: string };
type Wf = { id: string; kind: string; marketId: string | null; state: string; attempts: number; error: string | null; txid: string | null };
interface OverviewJson {
    process: { rssBytes: number; uptimeSeconds: number };
    health: Record<string, Check> | Failed;
    importLag: { lastRun: string | null; lastError: string | null; lastResult?: { seen: number; eligible: number; activated: number; ineligibleByCode: Record<string, number> } | null };
    oracleLag: { id: string; question: string; close_at: number }[];
    workflows: { failed: Wf[]; inFlight: Wf[]; pending: Wf[]; done?: Wf[] };
    liquidity: { market_id: string; outcome: string; side: string; offers: number; units: number }[];
    expiries: { id: string; vault_expires_at: string }[];
    wallets: Record<"operator" | "lp", { address: string; available: number } | Failed | null>;
}

const failed = (value: unknown): value is Failed => !!value && typeof value === "object" && "error" in value;
const workflowName = (kind: string) => kind.replace(/-/g, " ").replace(/^./, c => c.toUpperCase());
const marketLink = (id: string) => `/markets/${enc(id)}`;
const components: Record<string, { name: string; hint: string }> = {
    db: { name: "Market database", hint: "Check storage and database access." },
    arkd: { name: "Arkade operator", hint: "Check the operator endpoint and signer." },
    legacySigner: { name: "Legacy signer", hint: "Check the signer configured for earlier contracts." },
    executor: { name: "Executor", hint: "Check failed watches and the next vault expiries." },
    writer: { name: "Keeper writer", hint: "Check which app process holds the writer lease." },
    oracle: { name: "Attestors", hint: "Check how many configured attestors are reachable." },
};

export function Operator() {
    const overview = useAsync(async () => ({
        data: await api<OverviewJson>("/api/admin/overview"),
        checkedAt: new Date().toISOString(),
    }), []);
    const lastLive = useRef(0);
    useLive(() => {
        if (overview.loading || Date.now() - lastLive.current < 30_000) return;
        lastLive.current = Date.now();
        overview.reload();
    });
    const act = useAction();
    const importAct = useAction();
    const [marketId, setMarketId] = useState("");
    const [sets, setSets] = useState("10");
    const [yesAsk, setYesAsk] = useState("");
    const [noAsk, setNoAsk] = useState("");
    const id = marketId.trim();
    const post = (path: string, label: string, body?: unknown, action = act) => action.run(async (step) => {
        step(label);
        const result = await api<unknown>(path, { method: "POST", body });
        overview.reload();
        return <>
            <p>Request accepted.</p>
            <details className="ops-details"><summary>Server response</summary><pre className="json">{JSON.stringify(result, null, 2)}</pre></details>
        </>;
    });
    const elsewhere = overview.error instanceof ApiError && overview.error.status === 404;
    const liquidityOk = !!id && !!count(sets) && !!count(yesAsk) && !!count(noAsk);
    const now = useNow(30_000);
    const snapshot = overview.data;
    return (
        <div className="stack ops-view">
            <PageTitle eyebrow="Operations" title="Operator" art="operator">
                {!elsewhere && <button type="button" className="btn ghost" onClick={overview.reload} disabled={overview.loading}>{overview.loading ? "Refreshing…" : "Refresh overview"}</button>}
            </PageTitle>
            <p className="ops-intro">Monitor settlement, renewal, and the wallets that fund imports and liquidity.</p>
            {elsewhere ? <Panel title="Private console"><p>The operator console runs on the deployment’s admin port.</p><Link to="/markets">Back to markets</Link></Panel>
                : <>
                    {!!overview.error && <div className="stack">
                        <ErrorBox error={overview.error} onRetry={overview.reload} />
                        {snapshot && <p className="muted small">Showing the last successful overview.</p>}
                    </div>}
                    {snapshot && <ServiceHealth health={snapshot.data.health} checkedAt={snapshot.checkedAt} now={now} />}
                    <a className="ops-jump" href="#operator-actions">Jump to actions</a>
                    <div className="ops-columns">
                        {snapshot ? <Dashboard overview={snapshot.data} now={now} /> : <div>{!overview.error && <Loading what="overview" />}</div>}
                        <aside id="operator-actions" className="stack ops-actions" aria-label="Operator actions">
                            <Panel title="Source discovery">
                                <p className="muted small">Find eligible markets. An enabled issuer wallet funds activation.</p>
                                <button type="button" className="btn" disabled={importAct.busy} onClick={() => void post("/api/admin/import/run", "Running discovery", undefined, importAct)}>Run discovery</button>
                                <ActionStatus s={importAct} />
                            </Panel>
                            <Panel title="Market actions">
                                <label className="field">
                                    <span>Market ID</span>
                                    <input className="mono" autoComplete="off" spellCheck={false} value={marketId} onChange={(e) => setMarketId(e.target.value)} />
                                </label>
                                <div className="row-actions">
                                    <button type="button" className="btn" disabled={!id || act.busy} onClick={() => void post(`/api/admin/markets/${enc(id)}/activate`, "Requesting activation")}>Activate</button>
                                    <button type="button" className="btn danger" disabled={!id || act.busy}
                                        onClick={() => { if (window.confirm(`Hide market ${id} from public listings?`)) void post(`/api/admin/markets/${enc(id)}/hide`, "Hiding market"); }}>
                                        Hide listing
                                    </button>
                                </div>
                                <fieldset className="choices ops-liquidity">
                                    <legend>Seed liquidity</legend>
                                    <p className="muted small">Use the liquidity wallet to mint sets and post asks.</p>
                                    <label className="field"><span>Sets</span><input inputMode="numeric" value={sets} onChange={(e) => setSets(e.target.value)} /></label>
                                    <div className="row2">
                                        <label className="field"><span>Outcome A ask (sats)</span><input inputMode="numeric" value={yesAsk} onChange={(e) => setYesAsk(e.target.value)} /></label>
                                        <label className="field"><span>Outcome B ask (sats)</span><input inputMode="numeric" value={noAsk} onChange={(e) => setNoAsk(e.target.value)} /></label>
                                    </div>
                                    <button type="button" className="btn" disabled={!liquidityOk || act.busy}
                                        onClick={() => void post(`/api/admin/markets/${enc(id)}/liquidity`, "Queueing liquidity", { sets: sets.trim(), yesAsk: yesAsk.trim(), noAsk: noAsk.trim() })}>
                                        Seed liquidity
                                    </button>
                                </fieldset>
                                <ActionStatus s={act} />
                            </Panel>
                        </aside>
                    </div>
                </>}
        </div>
    );
}

function ServiceHealth({ health, checkedAt, now }: { health: OverviewJson["health"]; checkedAt: string; now: number }) {
    const services = failed(health) ? [] : Object.entries(health).sort(([, a], [, b]) => Number(a.ok) - Number(b.ok));
    const degraded = services.filter(([, service]) => !service.ok).length;
    const checked = now - Date.parse(checkedAt) < 1000 ? <time dateTime={checkedAt}>just now</time> : <Time t={checkedAt} now={now} />;
    return (
        <Panel title="Service health" className="ops-health" actions={<span className="muted small">Checked {checked}</span>}>
            {failed(health) ? <p className="error" role="status">{health.error}</p> : <>
                <p className="ops-health-summary" aria-live="polite">
                    {degraded ? `${degraded} ${degraded === 1 ? "service needs" : "services need"} attention` : services.length ? "All reporting services are healthy" : "No checks reported yet"}
                </p>
                <ul className="ops-health-grid">
                    {services.map(([id, check]) => (
                        <li key={id} data-health={check.ok ? "ready" : "degraded"}>
                            <div><strong>{components[id]?.name ?? workflowName(id)}</strong><span>{check.ok ? "Ready" : "Check"}</span></div>
                            {check.detail && <p>{check.detail}</p>}
                            {!check.ok && components[id] && <p>{components[id].hint}</p>}
                            {!check.ok && id === "executor" && <a className="ops-health-link" href="#vault-expiries">Review vault expiries</a>}
                        </li>
                    ))}
                </ul>
            </>}
        </Panel>
    );
}

function Dashboard({ overview, now }: { overview: OverviewJson; now: number }) {
    const { workflows, importLag } = overview;
    const books = new Set(overview.liquidity.map((entry) => entry.market_id)).size;
    return (
        <div className="stack">
            <Panel title="Funding and imports">
                <div className="ops-funding">
                    <Wallet label="Issuer wallet" wallet={overview.wallets.operator} />
                    <Wallet label="Liquidity wallet" wallet={overview.wallets.lp} />
                </div>
                <dl className="ops-facts">
                    <div><dt>Markets with open orders</dt><dd>{n(books)}</dd></div>
                    <div><dt>Last import</dt><dd>{importLag.lastRun ? <Time t={importLag.lastRun} now={now} /> : "Never run"}</dd></div>
                    <div><dt>Memory · uptime</dt><dd>{n(Math.round(overview.process.rssBytes / 2 ** 20))} MiB · {duration(overview.process.uptimeSeconds * 1000)}</dd></div>
                </dl>
                {importLag.lastError && <p className="notice danger">Last import failed. {importLag.lastError}</p>}
                {importLag.lastResult && <details className="ops-details">
                    <summary>Last import results</summary>
                    <p>{n(importLag.lastResult.seen)} seen · {n(importLag.lastResult.eligible)} eligible · {n(importLag.lastResult.activated)} opened</p>
                    <p className="muted small">{Object.entries(importLag.lastResult.ineligibleByCode).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([code, total]) => `${workflowName(code)} ${n(total)}`).join(" · ")}</p>
                </details>}
            </Panel>
            <Panel title="Workflow queue">
                <div className="ops-queue-counts">
                    <span data-alert={workflows.failed.length > 0 || undefined}><strong>{n(workflows.failed.length)}</strong> Failed</span>
                    <span><strong>{n(workflows.inFlight.length)}</strong> Submitting</span>
                    <span><strong>{n(workflows.pending.length)}</strong> Pending</span>
                </div>
                {workflows.failed.length + workflows.inFlight.length + workflows.pending.length === 0 && <p className="muted">No work is queued or needs attention.</p>}
                <WorkflowList title="Failed" rows={workflows.failed} open />
                <WorkflowList title="Submitting" rows={workflows.inFlight} open />
                <WorkflowList title="Pending" rows={workflows.pending} />
                <WorkflowList title="Recently completed" rows={workflows.done ?? []} />
            </Panel>
            <Panel title="Settlement and renewal">
                <section className="ops-followup">
                    <h3>Awaiting an outcome <span>{n(overview.oracleLag.length)}</span></h3>
                    {overview.oracleLag.length ? <ul className="plain">{overview.oracleLag.map((entry) => (
                        <li key={entry.id}><Link to={marketLink(entry.id)}>{entry.question}</Link> <span>Closed <Time t={new Date(entry.close_at * 1000)} now={now} /></span></li>
                    ))}</ul> : <p className="muted small">No closed markets are waiting for an outcome.</p>}
                </section>
                <section className="ops-followup" id="vault-expiries">
                    <h3>Next vault expiries</h3>
                    {overview.expiries.length ? <ul className="plain">{overview.expiries.slice(0, 5).map((entry) => (
                        <li key={entry.id}><Link to={marketLink(entry.id)}>Market {short(entry.id, 8, 4)}</Link> <span><Time t={entry.vault_expires_at} now={now} /></span></li>
                    ))}</ul> : <p className="muted small">No indexed vault expiries.</p>}
                </section>
            </Panel>
            <details className="ops-details ops-raw">
                <summary>Raw overview JSON</summary>
                <pre className="json">{JSON.stringify(overview, null, 2)}</pre>
            </details>
        </div>
    );
}

function Wallet({ label, wallet }: { label: string; wallet: OverviewJson["wallets"]["operator"] }) {
    return (
        <div className="ops-wallet">
            <h3>{label}</h3>
            {!wallet ? <p className="muted small">Not configured</p> : failed(wallet) ? <p className="error-text small">{wallet.error}</p> : <>
                <strong className="num">{sats(wallet.available)}</strong>
                <details className="ops-details">
                    <summary>Receive address</summary>
                    <p className="mono break">{wallet.address}</p>
                </details>
            </>}
        </div>
    );
}

function WorkflowList({ title, rows, open }: { title: string; rows: Wf[]; open?: boolean }) {
    if (rows.length === 0) return null;
    return (
        <details className="ops-details" open={open}>
            <summary>{title} ({n(rows.length)})</summary>
            <ul className="ops-workflows">
                {rows.map((entry) => (
                    <li key={entry.id}>
                        <div>
                            <strong>{workflowName(entry.kind)}</strong>
                            {entry.marketId && <Link to={marketLink(entry.marketId)}>Market {short(entry.marketId, 8, 4)}</Link>}
                            <span>{n(entry.attempts)} {entry.attempts === 1 ? "attempt" : "attempts"}</span>
                        </div>
                        {entry.error && <p className="error-text small">{entry.error}</p>}
                        {entry.txid && <p className="mono small break">Tx {short(entry.txid, 12, 8)}</p>}
                        <details className="ops-details"><summary>Workflow ID</summary><p className="mono break">{entry.id}</p></details>
                    </li>
                ))}
            </ul>
        </details>
    );
}
