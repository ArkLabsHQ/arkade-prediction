import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { base64, hex } from "@scure/base";
import { feedIdBytes, latestPackages, signable, type RedStonePackage } from "../../src/core/redstone.js";

export const liveBtcPackages = () => latestPackages("BTC", fetch, {
    url: process.env.REDSTONE_GATEWAY_URL || undefined,
    apiKey: process.env.REDSTONE_API_KEY || undefined,
});

export function signedBtcRound(timestampMilliseconds: number, values: readonly number[]): RedStonePackage[] {
    const time = hex.decode(BigInt(timestampMilliseconds).toString(16).padStart(12, "0"));
    return values.map((value, i) => {
        const secret = new Uint8Array(32).fill(i + 1);
        const point = secp256k1.getPublicKey(secret, false);
        const signerAddress = `0x${hex.encode(keccak_256(point.slice(1)).slice(-20))}`;
        const amount = hex.decode(BigInt(Math.round(value * 1e8)).toString(16).padStart(64, "0"));
        const digest = keccak_256(signable(feedIdBytes("BTC"), amount, time));
        const sig = secp256k1.sign(digest, secret, { prehash: false, format: "recovered" });
        return {
            timestampMilliseconds,
            dataPoints: [{ dataFeedId: "BTC", value }],
            signature: base64.encode(Uint8Array.of(...sig.slice(1), sig[0]! + 27)),
            signerAddress,
        };
    });
}
