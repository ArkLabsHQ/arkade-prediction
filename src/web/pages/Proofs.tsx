import type { ReactNode } from "react";
import type { MarketJson, ProofJobJson, ProofStage } from "../../shared/api.js";
import { api, enc, useLive } from "../api.js";
import { PageTitle } from "../Flow.js";
import { duration, n } from "../format.js";
import { ErrorBox, Link, Loading, Panel, Time, useAsync, useNow } from "../ui.js";
import "../operations.css";

const STEPS = [
    ["Polygon result", "Find Polymarket’s outcome in the Polygon settlement transaction."],
    ["Ethereum checkpoint", "Locate the Polygon checkpoint that includes the result block."],
    ["Ethereum finality", "Wait for Ethereum to finalize the block that posted the checkpoint."],
    ["Proof verification", "Generate and verify a proof from the collected evidence."],
] as const;

const STAGES: Record<ProofStage, { label: string; tone: string; step: number }> = {
    "waiting-source": { label: "Waiting for result", tone: "s-closed", step: 0 },
    "waiting-checkpoint": { label: "Waiting for checkpoint", tone: "s-closed", step: 1 },
    "waiting-l1-finality": { label: "Waiting for finality", tone: "s-closed", step: 2 },
    "witness-ready": { label: "Evidence ready", tone: "s-open", step: 3 },
    proving: { label: "Proving", tone: "s-closed", step: 3 },
    verified: { label: "Verified", tone: "s-open", step: 4 },
    failed: { label: "Tracking failed", tone: "s-failed", step: 0 },
};

const polygonTx = (tx: string) => `https://polygonscan.com/tx/${enc(tx)}`;
const polygonBlock = (b: number) => `https://polygonscan.com/block/${b}`;
const ethereumBlock = (b: number) => `https://etherscan.io/block/${b}`;
const External = ({ href, children }: { href: string; children: ReactNode }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
const ended = (j: ProofJobJson) => ["witness-ready", "verified", "failed"].includes(j.stage);
const elapsed = (j: ProofJobJson, now: number) => duration((ended(j) ? Date.parse(j.updatedAt) : now) - Date.parse(j.startedAt));
const completed = (j?: ProofJobJson) => j?.stage === "failed"
    ? j.checkpointL1Block !== null ? 2 : j.polygonBlock !== null ? 1 : 0
    : j ? STAGES[j.stage].step : 0;

export const isProofTracked = (m: MarketJson) => m.kind === "polymarket" && m.source?.provider === "polymarket" && m.oracle.policy === "platform-attestor";

function ProofStatus({ job }: { job: ProofJobJson }) {
    const stage = STAGES[job.stage];
    return <span className={`badge ${stage.tone}`}>{job.attempts > 0 && !ended(job) ? "Retrying data read" : stage.label}</span>;
}

function ProofTimeline({ job }: { job?: ProofJobJson }) {
    const at = completed(job);
    const facts: ReactNode[] = job ? [
        job.polygonBlock !== null && <External href={polygonBlock(job.polygonBlock)}>Polygon block {n(job.polygonBlock)}</External>,
        job.headerBlockId !== null && `Checkpoint ${n(job.headerBlockId)}`,
        job.checkpointL1Block !== null && <External href={ethereumBlock(job.checkpointL1Block)}>Ethereum block {n(job.checkpointL1Block)}</External>,
    ] : [];
    return (
        <ol className="proof-timeline" aria-label="Proof stages">
            {STEPS.map(([title, detail], i) => {
                const current = !!job && i === at;
                const status = i < at ? "Complete" : current && job.stage === "failed" ? "Failed"
                    : i === 3 && (!job || job.stage === "witness-ready" || i > at) ? "Unavailable"
                    : current ? job.attempts > 0 ? "Retrying" : "In progress" : "Pending";
                return (
                    <li key={title} data-status={status} aria-current={current ? "step" : undefined}>
                        <div className="proof-stage-title">
                            <strong>{title}</strong>
                            {(job || status === "Unavailable") && <span>{status}</span>}
                        </div>
                        <p>{status === "Unavailable" ? "Proof generation is disabled on this server." : detail}</p>
                        {facts[i] && <span className="proof-stage-fact">{facts[i]}</span>}
                    </li>
                );
            })}
        </ol>
    );
}

function ProofDiagnostic({ job, now }: { job: ProofJobJson; now: number }) {
    return (
        <>
            <div className="proof-diagnostic" data-alert={job.attempts > 0 || job.stage === "failed" || undefined}>
                <p aria-live="polite"><span key={job.stage} className="proof-stage-update">{job.detail || STAGES[job.stage].label}</span></p>
                <p className="muted small">
                    {job.attempts > 0 ? `${n(job.attempts)} consecutive read ${job.attempts === 1 ? "error" : "errors"}. ` : ""}
                    Last checked <Time t={job.updatedAt} now={now} />
                </p>
            </div>
            <details className="ops-details">
                <summary>Technical details</summary>
                <dl className="kv">
                    <dt>Stage</dt><dd className="mono">{job.stage}</dd>
                    <dt>Resolution tx</dt><dd className="mono break">{job.txHash ? <External href={polygonTx(job.txHash)}>{job.txHash}</External> : "Unavailable"}{job.logIndex !== null && ` (log ${job.logIndex})`}</dd>
                    <dt>Checkpoint</dt><dd className="mono break">{job.headerBlockId ?? "Unavailable"}{job.checkpointRoot && `\nroot ${job.checkpointRoot}`}</dd>
                    <dt>Ethereum block</dt><dd>{job.checkpointL1Block ?? "Unavailable"}</dd>
                    <dt>Tracking time</dt><dd>{elapsed(job, now)}</dd>
                </dl>
            </details>
        </>
    );
}

export function ProofPanel({ m }: { m: MarketJson }) {
    const proof = useAsync(() => api<{ job: ProofJobJson | null }>(`/api/markets/${enc(m.id)}/proof`).then((r) => r.job), [m.id]);
    useLive((changed) => {
        if (changed === "all" || changed.has(m.id)) proof.reload();
    });
    const now = useNow(15_000);
    const job = proof.data;
    return (
        <Panel title="Settlement evidence" className="proof-panel" actions={job && <ProofStatus job={job} />}>
            <p className="muted small">This market settles through its platform attestor. Proof tracking follows the same public result.</p>
            {!!proof.error && <ErrorBox error={proof.error} onRetry={proof.reload} />}
            {job === undefined ? !proof.error && <Loading what="proof progress" />
                : job === null ? <>
                    <p className="notice">{Date.parse(m.closeAt) > now ? "Tracking can start when the market closes." : "This market has no tracking record on this server yet."}</p>
                    <Link to="/proofs">How proof tracking works</Link>
                </> : <>
                    <ProofTimeline job={job} />
                    <ProofDiagnostic job={job} now={now} />
                </>}
        </Panel>
    );
}

function ProofJob({ job, now }: { job: ProofJobJson; now: number }) {
    const at = completed(job);
    return (
        <li className="proof-job">
            <div className="proof-job-head">
                <h3><Link to={`/markets/${enc(job.marketId)}`}>{job.question}</Link></h3>
                <ProofStatus job={job} />
            </div>
            <div className="proof-rail" role="img" aria-label={`${at} of ${STEPS.length} stages complete. ${STAGES[job.stage].label}.`}>
                {STEPS.map(([step], i) => <span key={step} data-done={i < at ? "true" : undefined} />)}
            </div>
            <p className="proof-job-detail">{job.detail || STAGES[job.stage].label}</p>
            <div className="proof-job-facts">
                {job.polygonBlock !== null && <External href={polygonBlock(job.polygonBlock)}>Polygon #{n(job.polygonBlock)}</External>}
                {job.headerBlockId !== null && <span>Checkpoint #{n(job.headerBlockId)}</span>}
                {job.checkpointL1Block !== null && <External href={ethereumBlock(job.checkpointL1Block)}>Ethereum #{n(job.checkpointL1Block)}</External>}
                <span>Tracked {elapsed(job, now)}</span>
                <span>Checked <Time t={job.updatedAt} now={now} /></span>
            </div>
        </li>
    );
}

export function ProofsPage() {
    const list = useAsync(() => api<{ jobs: ProofJobJson[] }>("/api/proofs?limit=100").then((r) => r.jobs), []);
    useLive(() => list.reload());
    const now = useNow(15_000);
    const jobs = list.data;
    return (
        <div className="stack ops-view">
            <PageTitle eyebrow="Public evidence" title="Proofs" art="proofs">
                <Link className="ops-link" to="/markets">Browse markets</Link>
            </PageTitle>
            <p className="ops-intro">Follow Polymarket results from Polygon to Ethereum. Settlement uses the platform attestor today. The tracker gathers public evidence for future proofs.</p>
            {!!list.error && <ErrorBox error={list.error} onRetry={list.reload} />}
            <Panel title="Tracked results" className="proof-results" actions={<button type="button" className="btn small ghost" onClick={list.reload} disabled={list.loading}>{list.loading ? "Checking…" : "Refresh"}</button>}>
                {jobs?.length ? <ul className="proof-jobs" aria-label="Tracked markets">{jobs.map((job) => <ProofJob key={job.marketId} job={job} now={now} />)}</ul>
                    : jobs ? <div className="proof-empty">
                        <h3>No results tracked yet</h3>
                        <p>When tracking is enabled, closed Polymarket markets will appear here as evidence becomes available.</p>
                    </div> : !list.error && <Loading what="tracked results" />}
            </Panel>
            <Panel title="How tracking works" className="proof-guide">
                <ProofTimeline />
            </Panel>
        </div>
    );
}
