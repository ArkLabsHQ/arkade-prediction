import { hex } from "@scure/base";
import { resolveMarket } from "../core/actions.js";
import { attestationMessage, evidenceDigest, signAttestation } from "../core/attestation.js";
import { verifyCertificate } from "../core/certificate.js";
import { slotSignatures, type VaultTerms } from "../core/market.js";
import { BINARY_VECTORS, type BinaryOutcome } from "../core/payout.js";
import type { CertificateJson, ConfigJson, MarketJson } from "../shared/api.js";
import { api, enc } from "./api.js";
import { logged, type Chain, type Session } from "./chain.js";
import { errMsg } from "./format.js";
import { addLog, readLog, updateLog, type LogEntry } from "./txlog.js";
import { verifiedTerms } from "./verify.js";

/** Earlier wallets generated separate keys for the markets they created. */
export function oracleKeyFor(s: Session | null, m: MarketJson): { key: string; sign(message: Uint8Array): Promise<Uint8Array> } | undefined {
    if (!s) return undefined;
    if (m.terms?.oracleKeys.includes(s.pubkey)) return { key: s.pubkey, sign: (msg) => s.identity.signMessage(msg, "schnorr") };
    const key = m.terms?.oracleKeys.find((k) => s.keystore.secrets.oracleKeys[k]);
    return key ? { key, sign: async (msg) => signAttestation(hex.decode(s.keystore.secrets.oracleKeys[key]!), msg) } : undefined;
}

type SignedEntry = LogEntry & { marketId: string; result: NonNullable<LogEntry["result"]> };

export function signedResult(e: LogEntry, config: ConfigJson): e is SignedEntry {
    return e.kind === "attest" && !!e.marketId && /^[a-f0-9]{32}$/.test(e.marketId) &&
        !!e.result && e.result.network === config.network && e.result.deploymentId === config.deploymentId;
}

const active = new Set<string>();
async function withResultLock(s: Session, id: string, work: () => Promise<void>) {
    const name = "apm.result." + s.script + "." + id;
    if (active.has(name)) throw new Error("Result delivery is already in progress.");
    active.add(name);
    try {
        if (!globalThis.navigator?.locks) return await work();
        await navigator.locks.request(name, { ifAvailable: true }, async lock => {
            if (!lock) throw new Error("This result is being handled in another tab.");
            await work();
        });
    } finally {
        active.delete(name);
    }
}

async function currentMarket(chain: Chain, config: ConfigJson, id: string, binding: string) {
    const market = await api<MarketJson>("/api/markets/" + enc(id), { signal: AbortSignal.timeout(15_000) });
    if (market.id !== id || !binding || market.terms?.binding !== binding) throw new Error("The funded market has changed.");
    const terms = await verifiedTerms(chain, config, market);
    if (Date.now() < Number(terms.closeAt) * 1000) throw new Error("Trading has not closed yet.");
    const recorded = market.resolution.certificate;
    if (recorded && !verifyCertificate(terms, recorded)) throw new Error("The published result could not be verified.");
    return { market, terms, recorded };
}

function retained(s: Session, entry: SignedEntry) {
    const current = readLog(s.script).find(e => e.id === entry.id);
    if (current?.marketId !== entry.marketId || current.status !== "signed" ||
        JSON.stringify(current.result) !== JSON.stringify(entry.result)) throw new Error("The saved result changed. Reopen this market.");
}

async function postResult(s: Session, entry: SignedEntry, alreadyAccepted: boolean) {
    if (!alreadyAccepted) {
        retained(s, entry);
        const reply = await api<{ accepted: boolean }>("/api/markets/" + enc(entry.marketId) + "/certificates", {
            body: entry.result.certificate, signal: AbortSignal.timeout(15_000),
        });
        if (reply?.accepted !== true) throw new Error("The server did not confirm delivery.");
    }
    retained(s, entry);
    updateLog(s.script, entry.id, { status: "delivered", error: undefined });
}

function rememberError(s: Session, entry: SignedEntry, error: unknown) {
    retained(s, entry);
    const message = errMsg(error);
    if (entry.error !== message) updateLog(s.script, entry.id, { error: message });
}

export async function retryResult(chain: Chain, s: Session, config: ConfigJson, id: string) {
    const candidate = readLog(s.script).find(e => e.id === id);
    if (!candidate || !signedResult(candidate, config) || candidate.status !== "signed") return;
    await withResultLock(s, candidate.marketId, async () => {
        const { certificate, binding } = candidate.result;
        try {
            const { market, terms, recorded } = await currentMarket(chain, config, candidate.marketId, binding);
            if (!verifyCertificate(terms, certificate) || oracleKeyFor(s, market)?.key !== certificate.signer ||
                certificate.sourceBlock !== null || !Number.isFinite(Date.parse(certificate.issuedAt)) || candidate.outcome !== certificate.outcome) {
                throw new Error("The saved signature does not match this wallet and market.");
            }
            const accepted = recorded?.signature === certificate.signature && recorded.signer === certificate.signer;
            if (!accepted && ((recorded && (recorded.signer === certificate.signer || recorded.outcome !== certificate.outcome)) ||
                (market.vault.outcome && market.vault.outcome !== certificate.outcome))) {
                throw new Error("A different result was recorded. Review the vault and certificate.");
            }
            await postResult(s, candidate, accepted);
        } catch (error) {
            rememberError(s, candidate, error);
            throw error;
        }
    });
}

export async function retrySignedResults(chain: Chain, s: Session, config: ConfigJson) {
    for (const e of readLog(s.script)) {
        if (e.status === "signed" && signedResult(e, config)) {
            await retryResult(chain, s, config, e.id).catch(() => undefined);
        }
    }
}

async function signResult(terms: VaultTerms, held: NonNullable<ReturnType<typeof oracleKeyFor>>, id: string,
    outcome: BinaryOutcome, note: string): Promise<CertificateJson> {
    const issuedAt = new Date().toISOString();
    const evidence = evidenceDigest({ market: id, outcome, note, at: issuedAt });
    const vector = BINARY_VECTORS[outcome];
    const signature = await held.sign(attestationMessage(terms.binding, evidence, vector));
    return {
        outcome, numerators: vector.numerators.map(String), denominator: String(vector.denominator),
        evidenceDigest: hex.encode(evidence), signature: hex.encode(signature), signer: held.key, sourceBlock: null, issuedAt,
    };
}

export async function resolveAsOracle(chain: Chain, s: Session, config: ConfigJson, shown: MarketJson,
    outcome: BinaryOutcome, note: string, step: (msg: string) => void) {
    await withResultLock(s, shown.id, async () => {
        step("Checking the market and vault");
        await verifiedTerms(chain, config, shown);
        const binding = shown.terms!.binding;
        const { market, terms, recorded } = await currentMarket(chain, config, shown.id, binding);
        const held = oracleKeyFor(s, market);
        if (!held) throw new Error("This wallet cannot sign the result for this market.");
        if (market.status !== "closed" || market.vault.phase !== "open" ||
            (recorded && (recorded.signer === held.key || recorded.outcome !== outcome))) {
            throw new Error("The market is no longer waiting for this result. Refresh to see the latest decision.");
        }
        const check = () => {
            if (readLog(s.script).some(e => e.marketId === market.id && signedResult(e, config))) {
                throw new Error("This wallet already signed a result. Check the original certificate.");
            }
        };
        check();
        step("Signing your result");
        const certificate = await signResult(terms, held, market.id, outcome, note);
        if (!verifyCertificate(terms, certificate)) throw new Error("This wallet could not verify the signature.");
        check();
        const label = outcome === "invalid" ? "50/50 split" : market.outcomes[outcome === "yes" ? 0 : 1];
        const id = addLog(s.script, {
            kind: "attest", status: "signed", label: "Signed result · " + label, marketId: market.id, outcome,
            result: { deploymentId: config.deploymentId, network: config.network, binding, certificate },
        });
        const entry = readLog(s.script).find(e => e.id === id);
        if (!entry || !signedResult(entry, config)) throw new Error("The signed result could not be saved.");
        if (terms.oracleThreshold === 1) {
            step("Submitting the vault result");
            try {
                await logged(chain, s, { kind: "resolve", label: "Resolve · " + label, marketId: market.id, outcome },
                    ctx => resolveMarket(ctx, terms, outcome, hex.decode(certificate.evidenceDigest),
                        slotSignatures(terms, [{ signer: held.key, signature: hex.decode(certificate.signature) }])));
            } catch {
                // The keeper can resolve from the same certificate if direct settlement was interrupted.
            }
        }
        step("Delivering the signed certificate");
        try {
            await postResult(s, entry, false);
        } catch (error) {
            rememberError(s, entry, error);
        }
    });
}
