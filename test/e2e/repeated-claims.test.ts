import { SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { expect, it } from "vitest";
import { CARRIER_SATS, mintSets, walletParty, type Ctx } from "../../src/core/actions.js";
import { attestationMessage, evidenceDigest, signAttestation } from "../../src/core/attestation.js";
import { claimBoxContract, claimBoxReceipts, claimReceipt } from "../../src/core/claimBox.js";
import { BINARY_VECTORS } from "../../src/core/payout.js";
import type { BoxJson, CertificateJson, MarketJson } from "../../src/shared/api.js";
import { connectArkade, faucet, indexerProvider, newWallet, spendableAt, waitFor } from "./env.js";
import { registeredMarket } from "./flows.js";
import { assetBalance, network, walletSend } from "./market.js";
import { startServer } from "./server.js";

it("recovers an interrupted payout and pays a later deposit to the same box", { timeout: 360_000 }, async () => {
    const ark = await connectArkade();
    const ctx: Ctx = { ark, net: network(ark), indexer: indexerProvider };
    let server = await startServer({
        port: 37429,
        env: {
            OPERATOR_MNEMONIC: "", LP_MNEMONIC: "", EXECUTOR_URL: "", EXECUTOR_ADMIN_URL: "",
            POLYMARKET_ENABLED: "false", DEV_ENDPOINTS: "false", KEEPER_INTERVAL_SECONDS: "2",
            APM_FAULT: "before-finalize:autoclaim",
        },
    });
    try {
        const creator = await newWallet();
        try {
            await faucet(await creator.wallet.getAddress(), 30_000);
            await waitFor(async () => (await creator.wallet.getBalance()).available >= 30_000, { what: "creator funding" });
            const creatorParty = await walletParty(creator.wallet, creator.identity);
            const { marketId, terms, oracleSecret, oracleKey } = await registeredMarket(server, ctx, {
                party: creatorParty, key: await creator.identity.xOnlyPublicKey(),
            }, 90);
            const marketPath = "/api/markets/" + marketId;
            await mintSets(ctx, creatorParty, terms, 2n);
            await waitFor(async () => (await assetBalance(creator, terms.assets.yes)) === 3n, { what: "three YES shares" });

            const owner = await SingleKey.fromRandomBytes().xOnlyPublicKey();
            const ownerScript = Uint8Array.from([0x51, 0x20, ...owner]);
            const contract = claimBoxContract(ark, terms, { owner, ownerScript });
            const script = hex.encode(contract.pkScript);
            const ownerHex = hex.encode(ownerScript);
            const registered = await server.api<BoxJson>("/api/boxes", {
                method: "POST",
                body: JSON.stringify({ marketId, owner: hex.encode(owner), ownerScript: ownerHex }),
            });
            expect(registered.status).toBe(201);
            expect(registered.body).toMatchObject({ script, status: "watching", coins: [] });

            const deposit = async (quantity: bigint) => ({
                txid: await walletSend(ark, creator, [{
                    script: contract.pkScript, amount: CARRIER_SATS, assets: [{ assetId: terms.assets.yes, amount: quantity }],
                }]),
                vout: 0, script, ownerScript: ownerHex, side: "yes" as const, quantity,
            });
            const first = await deposit(1n);
            await waitFor(async () => (await spendableAt(contract.pkScript)).some(c => c.txid === first.txid), { what: "first deposit" });
            await waitFor(async () => (await server.api<MarketJson>(marketPath)).body.status === "closed", {
                what: "scheduled close", timeoutMs: 120_000,
            });
            const evidence = evidenceDigest({ marketId, scenario: "repeated claims" });
            const certificate: CertificateJson = {
                outcome: "yes", numerators: ["1", "0"], denominator: "1", evidenceDigest: hex.encode(evidence),
                signature: hex.encode(signAttestation(oracleSecret, attestationMessage(terms.binding, evidence, BINARY_VECTORS.yes))),
                signer: oracleKey, sourceBlock: null, issuedAt: new Date().toISOString(),
            };
            expect((await server.api(marketPath + "/certificates", { method: "POST", body: JSON.stringify(certificate) })).status).toBe(200);
            const crashCode = await waitFor(async () => server.proc.exitCode ?? undefined, {
                what: "keeper crash before payout finalization", timeoutMs: 65_000,
            });
            expect(crashCode).toBe(137);
            const { vtxos: [spent] } = await indexerProvider.getVtxos({ outpoints: [{ txid: first.txid, vout: first.vout }] });
            expect(spent?.isSpent).toBe(true);
            expect(await spendableAt(ownerScript)).toEqual([]);
            const payoutHistory = () => claimBoxReceipts(ctx, terms, "yes", { owner, ownerScript });
            expect((await payoutHistory()).receipts).toEqual([]);

            server = await startServer({ port: 37430, dataDir: server.dataDir, env: { ...server.env, APM_FAULT: "" } });
            await waitFor(async () => (await server.api<MarketJson>(marketPath)).body.vault.outcome === "yes", { what: "YES resolution" });

            const claim = (ticket: typeof first) => waitFor(() => claimReceipt(ctx, terms, "yes", ticket), {
                what: ticket.quantity === 1n ? "first payout" : "second payout", timeoutMs: 65_000,
            });
            const claimedBox = async () => {
                const { body } = await server.api<{ boxes: BoxJson[] }>("/api/boxes?ownerScript=" + ownerHex);
                return body.boxes.length === 1 && body.boxes[0]?.status === "claimed" && body.boxes[0].coins.length === 0;
            };
            const firstReceipt = await claim(first);
            expect(firstReceipt).toMatchObject({ payout: 1000, carrier: 330 });
            expect(server.logs.some(line => line.includes('"msg":"finalized an interrupted submission"') && line.includes(firstReceipt.txid))).toBe(true);
            await waitFor(claimedBox, { what: "box marked claimed after the first payout" });
            const firstPayment = { txid: firstReceipt.txid, payout: 1_000n, deposit: 330n, yes: 1n, no: 0n };
            expect(await payoutHistory()).toEqual({ receipts: [firstPayment], incomplete: 0 });
            const second = await deposit(2n);
            const secondReceipt = await claim(second);
            expect(secondReceipt).toMatchObject({ payout: 2000, carrier: 330 });
            expect(firstReceipt.txid).not.toBe(secondReceipt.txid);
            await waitFor(claimedBox, { what: "box empty after the second payout" });
            expect(await spendableAt(contract.pkScript)).toEqual([]);
            const paid = await spendableAt(ownerScript);
            expect(paid.map(coin => [coin.txid, coin.value])).toEqual(expect.arrayContaining([
                [firstReceipt.txid, 1_330], [secondReceipt.txid, 2_330],
            ]));
            expect(paid).toHaveLength(2);

            const history = await payoutHistory();
            expect(history.incomplete).toBe(0);
            expect(history.receipts).toHaveLength(2);
            expect(history.receipts).toEqual(expect.arrayContaining([
                firstPayment,
                { txid: secondReceipt.txid, payout: 2_000n, deposit: 330n, yes: 2n, no: 0n },
            ]));
        } finally {
            await creator.wallet.dispose();
        }
    } finally {
        await server.stop();
    }
});
