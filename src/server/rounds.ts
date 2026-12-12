import { packageSignerKey, recentPackages, REDSTONE_PRIMARY_SIGNERS, type RedStoneGateway, type RedStonePackage } from "../core/redstone.js";
import { hex } from "@scure/base";
import { setTimeout as delay } from "node:timers/promises";
import { all, now, one, run, type Db } from "./db.js";

const LEAD_MS = 5_000;
const LATEST_MS = 20_000;
const TAIL_MS = 180_000;
const trusted = new Set(REDSTONE_PRIMARY_SIGNERS);

export interface NeededRound {
    feed: string;
    roundMs: number;
}

function missingRounds(db: Db, at: number): NeededRound[] {
    const rows = all<{ snapshot: string }>(db, `SELECT source_snapshot snapshot FROM markets
        WHERE oracle_policy = 'redstone' AND status IN ('activating','open','closed') AND timeout_at * 1000 > ?`, at);
    const out = new Map<string, NeededRound>();
    for (const r of rows) {
        const u = JSON.parse(r.snapshot).updown as { feed: string; startAtMs: number; endAtMs: number } | undefined;
        if (!u) continue;
        for (const roundMs of [u.startAtMs, u.endAtMs]) {
            if (at < roundMs - LEAD_MS || storedRound(db, u.feed, roundMs)) continue;
            out.set(`${u.feed}:${roundMs}`, { feed: u.feed, roundMs });
        }
    }
    return [...out.values()];
}

/** Rounds the primary live stream can still serve. */
export function neededRounds(db: Db, at = Date.now()): NeededRound[] {
    return missingRounds(db, at).filter(({ roundMs }) => at <= roundMs + TAIL_MS);
}

export function storedRound(db: Db, feed: string, roundMs: number): RedStonePackage[] | undefined {
    const row = one<{ packages: string }>(db, "SELECT packages FROM price_rounds WHERE feed = ? AND round_ms = ?", feed, roundMs);
    return row ? (JSON.parse(row.packages) as RedStonePackage[]) : undefined;
}

export async function captureTick(db: Db, quorum: number, fetchImpl: typeof fetch = fetch, at = Date.now(), gateway?: RedStoneGateway): Promise<number> {
    const groups = new Map<number | undefined, NeededRound[]>();
    for (const round of missingRounds(db, at)) {
        const request = at - round.roundMs <= LATEST_MS ? undefined : round.roundMs;
        groups.set(request, [...(groups.get(request) ?? []), round]);
    }
    let stored = 0;
    let requested = false;
    const errors: unknown[] = [];
    const latestFirst = [...groups].sort(([a], [b]) => (b ?? Number.MAX_SAFE_INTEGER) - (a ?? Number.MAX_SAFE_INTEGER));
    for (const [timestamp, rounds] of latestFirst) {
        if (requested && gateway?.apiKey) await delay(1100);
        requested = true;
        const packages = await recentPackages(rounds.map(({ feed }) => feed), fetchImpl, gateway, timestamp).catch((err) => {
            errors.push(err);
            return undefined;
        });
        if (!packages) continue;
        for (const { feed, roundMs } of rounds) {
            const signers = new Set<string>();
            const verified = (packages[feed] ?? []).filter((pkg) => {
                if (pkg.timestampMilliseconds !== roundMs) return false;
                const signer = hex.encode(packageSignerKey(pkg));
                if (!trusted.has(signer) || signers.has(signer)) return false;
                signers.add(signer);
                return true;
            });
            if (signers.size < quorum) continue;
            run(db, "INSERT OR IGNORE INTO price_rounds(feed, round_ms, packages, captured_at) VALUES (?, ?, ?, ?)", feed, roundMs, JSON.stringify(verified), now());
            stored++;
        }
    }
    if (stored === 0 && errors.length > 0) throw errors[0];
    return stored;
}
