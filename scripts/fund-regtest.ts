import { ArkAddress } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import type { ConfigJson } from "../src/shared/api.js";
import { ARK_URL, ESPLORA_URL, arkProvider, faucet, indexerProvider, waitFor } from "../test/e2e/env.js";

type WalletInfo = { address: string; available: number };
type Overview = { wallets: { operator?: WalletInfo; lp?: WalletInfo } };
const app = process.env.APM_URL ?? "http://127.0.0.1:41900";
const admin = process.env.APM_ADMIN_URL ?? "http://127.0.0.1:41901";
const minimum = 250_000;
const target = 600_000;

async function get<T>(url: string): Promise<T> {
    const r = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
    if (!r.ok) throw new Error(`${url} returned ${r.status}`);
    return r.json() as Promise<T>;
}

async function seed() {
    for (const endpoint of [ARK_URL, ESPLORA_URL, app, admin]) {
        const url = new URL(endpoint);
        if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) {
            throw new Error("regtest funding requires local loopback services");
        }
    }
    const [operator, config] = await Promise.all([arkProvider.getInfo(), get<ConfigJson>(`${app}/api/config`)]);
    if (operator.network !== "regtest" || config.network !== "regtest"
        || config.arkServerUrl !== ARK_URL || config.arkSignerPubkey !== operator.signerPubkey) {
        throw new Error("regtest funding requires the demo app on the isolated operator");
    }
    if (!config.devFaucet) return;
    const overview = () => get<Overview>(`${admin}/api/admin/overview`);
    const { wallets } = await overview();
    const plan = await Promise.all((["operator", "lp"] as const).map(async (role) => {
        const wallet = wallets[role];
        if (!wallet || !Number.isSafeInteger(wallet.available) || wallet.available < 0) {
            throw new Error(`could not read the ${role} wallet balance`);
        }
        const address = ArkAddress.decode(wallet.address);
        if (address.hrp !== "tark" || hex.encode(address.serverPubKey) !== operator.signerPubkey.slice(-64)) {
            throw new Error(`the ${role} wallet uses a different operator`);
        }
        const script = hex.encode(address.pkScript);
        const freshBalance = async () => {
            const { vtxos } = await indexerProvider.getVtxos({ scripts: [script], spendableOnly: true });
            return vtxos.filter(v => !v.isSpent && !v.isSwept && !v.assets?.length &&
                v.expiresAt && v.expiresAt.getTime() > Date.now() + 15 * 60_000)
                .reduce((sum, v) => sum + v.value, 0);
        };
        const fresh = await freshBalance();
        return { role, address: wallet.address, freshBalance, amount: fresh < minimum ? target - fresh : 0 };
    }));
    for (const { role, address, amount, freshBalance } of plan) {
        if (!amount) continue;
        await faucet(address, amount);
        await waitFor(async () => (await freshBalance()) >= minimum, { what: `${role} funding` });
        console.log(`seeded the ${role} wallet with ${amount.toLocaleString("en-US")} test sats`);
    }
}

seed().then(() => process.exit(0), (error) => {
    console.error(String(error));
    process.exit(1);
});
