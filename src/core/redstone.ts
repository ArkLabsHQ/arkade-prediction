import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { base64, hex } from "@scure/base";

export const REDSTONE_GATEWAY = "https://oracle-gateway.a.redstone.finance";

export interface RedStoneGateway {
    url?: string;
    apiKey?: string;
}

/**
 * redstone-primary-prod signers as 0x10 keys, recovered from their own signatures on BTC and ETH (2026-10-09).
 * Vaults commit to signer keys, so a server could otherwise commit keys it controls; clients and activation refuse
 * any set outside this list. Update it when RedStone rotates signers.
 */
export const REDSTONE_PRIMARY_SIGNERS = [
    "1002490f08821dea02d23683f170459aa6317dd65b544aac1df514f2e657f87ac00b",
    "10029a0e6cada7938a0fc616578aff2b11337d90ec4e99e9fee95e57e9d8371562b3",
    "1003683f7100d67fbaccae68db4d146f7bc3090c5cbcb1351e333efd58d42f609cee",
    "1003a221496ff2436da121796c11f888cc4e2155da7e36bd1148c9466fb54627f15e",
    "1003f23aa199aeda6e55628e0ec88194c47713ba260898aae4483fb2f166c7e29b16",
];

export interface RedStonePackage {
    timestampMilliseconds: number;
    signature: string;
    signerAddress: string;
    dataPoints: { dataFeedId: string; value: number }[];
}

export interface PriceReport {
    /** Per committed signer, in slot order: its own signed value and time, or zeros and an empty signature. */
    values: Uint8Array[];
    stamps: Uint8Array[];
    signatures: Uint8Array[];
    prices: (bigint | undefined)[];
    /** Median of the signed prices present. */
    price: bigint;
}

const be = (n: bigint, len: number) => {
    const out = new Uint8Array(len);
    for (let i = len - 1; i >= 0; i--, n >>= 8n) out[i] = Number(n & 0xffn);
    return out;
};

export function feedIdBytes(feed: string): Uint8Array {
    const b = new TextEncoder().encode(feed);
    if (b.length > 32) throw new Error("feed id longer than 32 bytes");
    const out = new Uint8Array(32);
    out.set(b);
    return out;
}

// ponytail: the gateway only exposes the value as a JSON float; x1e8 rounding reproduces what was signed.
const scaled = (v: number) => BigInt(Math.round(v * 1e8));

/** The 77 bytes a RedStone signer signs for a single data point. */
export function signable(feed: Uint8Array, value: Uint8Array, timestampMs: Uint8Array): Uint8Array {
    return new Uint8Array([...feed, ...value, ...timestampMs, ...be(32n, 4), ...be(1n, 3)]);
}

/** Compressed key of a package's signer, as a 0x10 attestor key, recovered from its own signature. */
export function packageSignerKey(p: RedStonePackage): Uint8Array {
    return packageSigner(p).key;
}

function packageSigner(p: Omit<RedStonePackage, "signerAddress"> & { signerAddress?: string }) {
    const dp = p.dataPoints[0]!;
    const sig = base64.decode(p.signature);
    if (sig.length !== 65) throw new Error("invalid RedStone signature length");
    const h = keccak_256(signable(feedIdBytes(dp.dataFeedId), be(scaled(dp.value), 32), be(BigInt(p.timestampMilliseconds), 6)));
    const key = secp256k1.Signature.fromBytes(sig.slice(0, 64), "compact").addRecoveryBit(sig[64]! - 27).recoverPublicKey(h);
    const address = `0x${hex.encode(keccak_256(key.toBytes(false).slice(1)).slice(-20))}`;
    if (p.signerAddress !== undefined && address !== p.signerAddress.toLowerCase()) throw new Error(`package signature does not recover ${p.signerAddress}`);
    return { address, key: Uint8Array.from([0x10, ...key.toBytes(true)]) };
}

/** Places each committed signer's package for round settleAtMs in its slot; others get an empty slot. */
export function priceReport(feed: string, packages: RedStonePackage[], signers: Uint8Array[], settleAtMs: bigint): PriceReport {
    const slots = signers.map((k) => hex.encode(k));
    const report: PriceReport = {
        values: signers.map(() => new Uint8Array(32)), stamps: signers.map(() => new Uint8Array(6)),
        signatures: signers.map(() => new Uint8Array(0)), prices: signers.map(() => undefined), price: 0n,
    };
    for (const p of packages) {
        const dp = p.dataPoints.find((d) => d.dataFeedId === feed);
        if (!dp || p.dataPoints.length !== 1 || BigInt(p.timestampMilliseconds) !== settleAtMs) continue;
        let slot: number;
        try {
            slot = slots.indexOf(hex.encode(packageSignerKey(p)));
        } catch {
            continue;
        }
        if (slot < 0 || report.prices[slot] !== undefined) continue;
        report.prices[slot] = scaled(dp.value);
        report.values[slot] = be(scaled(dp.value), 32);
        report.stamps[slot] = be(BigInt(p.timestampMilliseconds), 6);
        report.signatures[slot] = base64.decode(p.signature).slice(0, 64);
    }
    const present = report.prices.filter((x): x is bigint => x !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (present.length === 0) throw new Error(`no package for ${feed} from a committed signer`);
    report.price = present[Math.floor(present.length / 2)]!;
    return report;
}

type GatewayPackage = Omit<RedStonePackage, "signerAddress" | "dataPoints"> & {
    signerAddress?: string;
    dataPoints: { dataFeedId: string; value: number | string; decimals?: number; valueByteSize?: number }[];
};

export async function recentPackages(
    feeds: readonly string[], fetchImpl: typeof fetch = fetch, gateway: RedStoneGateway = {}, roundMs?: number,
): Promise<Record<string, RedStonePackage[]>> {
    if (!feeds.length) return {};
    const url = new URL(gateway.url ?? REDSTONE_GATEWAY);
    if (gateway.apiKey && url.protocol !== "https:") throw new Error("RedStone credentials require an HTTPS gateway");
    const route = roundMs === undefined ? "latest" : "historical";
    const timestamp = roundMs === undefined ? "" : `/${roundMs}`;
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/v2/data-packages/${route}-by-data-feeds/redstone-primary-prod${timestamp}`;
    url.searchParams.set("dataFeedIds", [...new Set(feeds)].sort().join(","));
    const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(5_000),
        redirect: "error",
        ...(gateway.apiKey ? { headers: { "x-api-key": gateway.apiKey } } : {}),
    });
    if (roundMs !== undefined && response.status === 404) return {};
    if (!response.ok) {
        const credentials = !gateway.apiKey && [401, 403].includes(response.status) ? ". Configure REDSTONE_API_KEY." : "";
        throw new Error(`RedStone gateway answered ${response.status}${credentials}`);
    }
    const body = await response.json() as Record<string, GatewayPackage[] | undefined>;
    return Object.fromEntries([...new Set(feeds)].map((feed) => [feed, (body[feed] ?? []).flatMap((raw) => {
        const dp = raw?.dataPoints?.[0];
        if (raw?.dataPoints?.length !== 1 || dp?.dataFeedId !== feed) return [];
        if ((dp.decimals ?? 8) !== 8 || (dp.valueByteSize ?? 32) !== 32) return [];
        const value = typeof dp.value === "string" && dp.value.trim() ? Number(dp.value) : dp.value;
        if (typeof value !== "number" || value < 0 || !Number.isSafeInteger(Math.round(value * 1e8))) return [];
        if (!Number.isSafeInteger(raw.timestampMilliseconds) || raw.timestampMilliseconds <= 0 || raw.timestampMilliseconds >= 2 ** 48) return [];
        if (roundMs !== undefined && raw.timestampMilliseconds !== roundMs) return [];
        const pkg = { ...raw, dataPoints: [{ dataFeedId: feed, value }] };
        try {
            return [{ ...pkg, signerAddress: packageSigner(pkg).address }];
        } catch {
            return [];
        }
    })]));
}

export async function latestPackages(
    feed: string, fetchImpl: typeof fetch = fetch, gateway: RedStoneGateway = {},
): Promise<RedStonePackage[]> {
    return (await recentPackages([feed], fetchImpl, gateway))[feed] ?? [];
}
