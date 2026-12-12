import type { ReactNode } from "react";
import { useApp } from "./ctx.js";
import { hasKeystore } from "./keystore.js";
import { Link, usePath, useSearch } from "./ui.js";
import { walletReturn } from "./destinations.js";
import "./flow.css";

type Illustration = "wallet" | "portfolio" | "proofs" | "create" | "operator";

function PixelIcon({ art }: { art: Illustration }) {
    const color = "#aa87ff", sun = "#ff8653", shade = "#55359c", light = "#f3d9ff";
    return <svg className="flow-icon" viewBox="0 0 42 36" aria-hidden="true" shapeRendering="crispEdges">
        <path fill={shade} d="M3 32h36v2H3z" opacity=".6" />
        {art === "wallet" && <>
            <path fill={sun} d="M9 10h5V8h4V6h6V4h5v15H9z"/>
            <path fill={shade} d="M5 11h29v19H7v-2H5z"/>
            <path fill={color} d="M5 11h27v2H7v2h28v13H7v-2H5z"/>
            <path fill={light} d="M7 15h25v2H7zM23 18h14v8H23z"/>
            <path fill="#392369" d="M25 20h12v5H25z"/><path fill={sun} d="M27 21h3v3h-3z"/>
        </>}
        {art === "portfolio" && <>
            <path fill={shade} d="M5 21h8v9H5zm11-6h8v15h-8zm11-5h8v20h-8z"/>
            <path fill={color} d="M5 21h6v7H5zm11-6h6v13h-6z"/><path fill={sun} d="M27 10h6v18h-6z"/>
            <path fill={light} d="M5 21h6v2H5zm11-6h6v2h-6zm11-5h6v2h-6z"/>
        </>}
        {art === "create" && <>
            <path fill={shade} d="M7 6h21v24H7z"/><path fill={color} d="M7 6h19v22H7z"/>
            <path fill={light} d="M10 10h13v2H10zm0 5h8v2h-8zm0 5h6v2h-6z"/>
            <path fill={sun} d="M18 22h3v-3h3v-3h3v-3h3v-3h3V7h3v3h3v3h-3v3h-3v3h-3v3h-3v3h-3v3h-6z"/>
            <path fill={light} d="M18 25h3v3h-3zm15-18h3v3h-3z"/>
        </>}
        {art === "proofs" && <>
            <path fill={shade} d="M6 8h7V6h5V4h6v2h5v2h7v10h-3v5h-3v3h-4v3h-3v2h-4v-2h-4v-3h-4v-3H9v-5H6z"/>
            <path fill={color} d="M9 11h6V9h5V7h2v2h5v2h6v7h-3v4h-3v2h-3v2h-6v-2h-3v-2h-3v-4H9z"/>
            <path fill={light} d="M14 15h3v3h3v-3h3v-3h3v-2h3v4h-3v3h-3v3h-3v2h-3v-3h-3z"/>
        </>}
        {art === "operator" && [6,15,24].map((y,i) => <g key={y}>
            <path fill={i===1 ? shade : color} d={`M5 ${y}h31v7H5z`} />
            <path fill={i===1 ? light : shade} d={`M8 ${y+2}h14v3H8z`} />
            <rect fill={sun} x={30} y={y+2} width="3" height="3"/>
        </g>)}
        <path fill={sun} d="M3 3h2v2H3zM37 3h2v2h2v2h-2v2h-2V7h-2V5h2z"/>
    </svg>;
}

export function PageTitle({ eyebrow, title, art, children }: { eyebrow: string; title: string; art: Illustration; children?: ReactNode }) {
    return <header className="flow-head">
        <PixelIcon art={art}/>
        <div><p>{eyebrow}</p><h1>{title}</h1></div>
        {children && <div className="flow-actions">{children}</div>}
    </header>;
}

export function Journey({ steps, current, label }: { steps: readonly string[]; current: number; label: string }) {
    return <ol className="flow-journey" aria-label={label}>{steps.map((step, i) =>
        <li key={step} data-done={i < current} aria-current={i === current ? "step" : undefined}>
            <span aria-hidden="true">{i < current ? "✓" : i + 1}</span>{step}
        </li>)}</ol>;
}

export function WalletGate({ action }: { action: string }) {
    const { chain, chainError, reconnect, openingWallet } = useApp();
    const path = usePath(), search = useSearch();
    const saved = hasKeystore();
    return <section className="wallet-gate">
        <PixelIcon art="wallet"/>
        <div><h2>{saved ? "Wallet locked" : "Set up your wallet"}</h2>
            <p>{saved ? "Unlock your wallet" : "Create or restore a wallet"} to {action}. You can return here after setup.</p></div>
        {chainError ? <button className="btn" type="button" onClick={reconnect}>Retry connection</button>
            : !chain || openingWallet ? <p className="state busy" role="status">{openingWallet ? "Opening wallet…" : "Connecting…"}</p>
            : <Link className="btn primary" to={"/wallet?returnTo=" + encodeURIComponent(path + search)}>{saved ? "Unlock wallet" : "Set up wallet"}</Link>}
    </section>;
}

export function WalletReturn() {
    const target = walletReturn(new URLSearchParams(useSearch()).get("returnTo"));
    if (!target) return null;
    return <div className="flow-return"><span>Wallet connected</span><Link className="btn primary" to={target.path}>Back to {target.label}<span aria-hidden="true"> →</span></Link></div>;
}
