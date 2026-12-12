import { EsploraProvider, InMemoryContractRepository, InMemoryWalletRepository, SingleKey, Wallet } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import {
    CARRIER_SATS, execute, issueMarketAssets, openVault, postOffer, selectWalletInputs, takeOffers, walletParty, type Ctx,
} from "../core/actions.js";
import { claimBoxContract } from "../core/claimBox.js";
import { bindingOf } from "../core/definition.js";
import { oracleSlots, type VaultTerms } from "../core/market.js";
import type { OfferTerms } from "../core/offers.js";
import {
    coinFromJson, offerTermsFromJson, offerTermsToJson, termsToJson, type BoxJson, type ConfigJson, type CreateMarketRequest,
    type MarketJson, type OfferJson, type Outcome, type PostOfferRequest, type RegisterBoxRequest,
} from "../shared/api.js";
import { demoDefinition } from "../shared/demo.js";
import { api, refreshOffers } from "./api.js";
import { waitFor, type Chain } from "./chain.js";
import { checkLegs, verifiedTerms } from "./verify.js";

export interface DemoRound {
    id: string;
    pick: Outcome;
    phase: "funding" | "creating" | "listing" | "buying" | "watching";
    closeAt: number;
    buyerScript?: string;
    boxScript?: string;
    tradeTxid?: string;
    boxVout?: number;
    genesisTxid?: string;
    vaultTxid?: string;
    offerTxid?: string;
}

export function ticketKey(config: ConfigJson) {
    return "apm.race." + config.arkSignerPubkey;
}

export function loadRound(key: string) {
    try {
        const saved = JSON.parse(localStorage.getItem(key) ?? "null") as DemoRound | null;
        return saved && /^[0-9a-f]{64}$/.test(saved.tradeTxid ?? "") && /^[0-9a-f]{32}$/.test(saved.id)
            && (saved.pick === "yes" || saved.pick === "no") && /^[0-9a-f]{64}$/.test(saved.vaultTxid ?? "") ? saved : null;
    } catch { return null; }
}

export const PRICE = 500n;
export const ROUND_MS = 80_000;
const MIN_REGISTRATION_MS = 61_000;

async function temporaryTrader(chain: Chain, config: ConfigJson, wallets: Wallet[]) {
    const identity = SingleKey.fromRandomBytes();
    const wallet = await Wallet.create({
        identity,
        arkProvider: chain.arkProvider,
        indexerProvider: chain.indexer,
        onchainProvider: new EsploraProvider(config.esploraUrl),
        storage: {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        },
        settlementConfig: false,
        walletMode: "static",
    });
    wallets.push(wallet);
    return { wallet, party: await walletParty(wallet, identity), key: await identity.xOnlyPublicKey() };
}

type Trader = Awaited<ReturnType<typeof temporaryTrader>>;

async function fund(trader: Trader, amount: bigint): Promise<void> {
    const { txid } = await api<{ txid: string }>("/api/dev/faucet", {
        body: { address: await trader.wallet.getAddress(), amountSats: Number(amount) },
    });
    await waitFor(async () => (await trader.party.coins()).some((c) => c.txid === txid && BigInt(c.value) === amount), 30_000, "faucet funds");
}

async function registerBox(chain: Chain, trader: Trader, marketId: string, terms: VaultTerms) {
    const contract = claimBoxContract(chain.ark, terms, { owner: trader.key, ownerScript: trader.party.script });
    const body: RegisterBoxRequest = { marketId, owner: hex.encode(trader.key), ownerScript: hex.encode(trader.party.script) };
    const box = await api<BoxJson>("/api/boxes", { body });
    if (box.script !== hex.encode(contract.pkScript) || box.marketId !== marketId || box.ownerScript !== body.ownerScript) {
        throw new Error("The demo claim box did not match the box registered by the server.");
    }
    return contract;
}

export async function startRound(chain: Chain, config: ConfigJson, pick: Outcome, report: (round: DemoRound) => void): Promise<DemoRound> {
    if (config.network !== "regtest" || !config.devFaucet || !config.demoOracleKey || !/^[0-9a-f]{64}$/.test(config.demoOracleKey)) {
        throw new Error("This demo requires regtest with the faucet and demo oracle enabled.");
    }
    if ((await chain.arkProvider.getInfo()).network !== "regtest") throw new Error("The Arkade operator is not running on regtest.");
    const unitSats = BigInt(config.unitSats);
    const creatorFunds = unitSats + 4n * CARRIER_SATS;
    if (unitSats <= PRICE || unitSats % 2n !== 0n || creatorFunds > 1_000_000n) {
        throw new Error("The configured share value is outside the range supported by this demo.");
    }

    let round: DemoRound = { id: hex.encode(crypto.getRandomValues(new Uint8Array(16))), pick, phase: "funding", closeAt: 0 };
    const update = (patch: Partial<DemoRound>) => {
        round = { ...round, ...patch };
        report(round);
    };
    const deadline = (bufferMs = 0) => {
        if (Date.now() + bufferMs >= round.closeAt) throw new Error("The round is too close to its deadline. Start a fresh demo round.");
    };
    let pendingTxid: string | undefined;
    const ctx: Ctx = {
        ...chain.ctx,
        beforeSubmit: async (pending) => {
            deadline();
            pendingTxid = pending.txid;
            await chain.ctx.beforeSubmit?.(pending);
        },
    };

    const wallets: Wallet[] = [];
    update({});
    try {
        const creator = await temporaryTrader(chain, config, wallets);
        const buyer = await temporaryTrader(chain, config, wallets);
        await fund(creator, creatorFunds);
        await fund(buyer, PRICE + 2n * CARRIER_SATS);
        const closeAt = Math.floor((Date.now() + ROUND_MS) / 1000) * 1000;
        update({ phase: "creating", closeAt, buyerScript: hex.encode(buyer.party.script) });
        const definition = demoDefinition(closeAt);
        const oracleKeys = oracleSlots([hex.decode(config.demoOracleKey)], 1);
        const { assets, genesisTxid } = await issueMarketAssets(ctx, creator.party, round.id, 1n);
        pendingTxid = undefined;
        update({ genesisTxid });
        const terms: VaultTerms = {
            vaultVersion: 3, assets, unitSats, capSats: CARRIER_SATS + unitSats,
            oracleKeys, oracleThreshold: 1,
            binding: bindingOf({
                vaultVersion: 3, network: "regtest", arkSigner: chain.ark.serverKey, emulatorSigner: chain.ark.emulatorKey,
                marketId: round.id, definition, unitSats, assets, oracleKeys: oracleKeys.map((key) => hex.encode(key)),
                oracleThreshold: 1, oracleEpoch: 1,
            }),
            closeAt: BigInt(definition.closeAtUnix), timeoutAt: BigInt(definition.timeoutAtUnix),
            exitDelaySeconds: BigInt(config.exitDelaySeconds),
        };
        deadline(MIN_REGISTRATION_MS + 2_000);
        const { txid: vaultTxid } = await openVault(ctx, creator.party, terms, 1n, CARRIER_SATS);
        pendingTxid = undefined;
        update({ vaultTxid });
        deadline(MIN_REGISTRATION_MS);
        const request: CreateMarketRequest = {
            ...definition, marketId: round.id, oracle: { policy: "dev-oracle", keys: [config.demoOracleKey], threshold: 1 },
            genesisTxid, vaultTxid, terms: termsToJson(terms),
        };
        const market = await api<MarketJson>("/api/markets", { body: request });
        if (market.id !== round.id || market.status !== "open" || market.genesisTxid !== genesisTxid || market.vaultTxid !== vaultTxid) {
            throw new Error("The listed market did not match the funded demo round.");
        }
        const audited = await verifiedTerms(chain, config, market);
        const [buyerBox, creatorBox] = await Promise.all([
            registerBox(chain, buyer, market.id, audited), registerBox(chain, creator, market.id, audited),
        ]);

        update({ phase: "listing", boxScript: hex.encode(buyerBox.pkScript) });
        const offerTerms: OfferTerms = {
            side: "sell", maker: creator.key, makerScript: creator.party.script, assetId: audited.assets[pick],
            priceSats: PRICE, minFill: 1n, expiresAt: audited.closeAt, reserveSats: CARRIER_SATS,
            exitDelaySeconds: audited.exitDelaySeconds,
        };
        const { txid: offerTxid, contract } = await postOffer(ctx, creator.party, offerTerms, 1n);
        pendingTxid = undefined;
        update({ offerTxid });
        const script = hex.encode(contract.pkScript);
        await waitFor(async () => {
            const { vtxos } = await chain.indexer.getVtxos({ scripts: [script], spendableOnly: true });
            return vtxos.some((v) => v.txid === offerTxid && !v.isSpent);
        }, 12_000, "the demo order on Arkade");
        deadline();
        const offerRequest: PostOfferRequest = { marketId: market.id, terms: offerTermsToJson(offerTerms), fundingTxid: offerTxid };
        const offer = await api<OfferJson>("/api/offers", { body: offerRequest });
        checkLegs(chain.ark, [offer], "buy", audited.assets[pick]);
        if (offer.script !== script || offer.coin?.txid !== offerTxid || offer.marketId !== market.id) {
            throw new Error("The listed order did not match the funded demo order.");
        }

        update({ phase: "buying" });
        const otherClaim = { assetId: audited.assets[pick === "yes" ? "no" : "yes"], amount: 1n };
        const inputs = await selectWalletInputs(creator.party, 2n * CARRIER_SATS, [otherClaim]);
        const assetsIn = inputs.flatMap(({ coin }) => coin.assets ?? []);
        if (assetsIn.length !== 1 || assetsIn[0]?.assetId !== otherClaim.assetId || assetsIn[0]?.amount !== otherClaim.amount) {
            throw new Error("The demo trader is missing the one share reserved for its claim box.");
        }
        const total = inputs.reduce((value, { coin }) => value + BigInt(coin.value), 0n);
        const { txid: creatorBoxTxid } = await execute(ctx, inputs, [
            { script: creatorBox.pkScript, amount: CARRIER_SATS, assets: [otherClaim] },
            { script: creator.party.script, amount: total - CARRIER_SATS },
        ], creator.party);
        pendingTxid = undefined;

        const { txid: tradeTxid, receiveVout } = await takeOffers(ctx, buyer.party, [
            { offer: { terms: offerTermsFromJson(offer.terms), coin: coinFromJson(offer.coin) }, qty: 1n },
        ], { maxSpendSats: PRICE, receiveScript: buyerBox.pkScript });
        pendingTxid = undefined;
        update({ tradeTxid, boxVout: receiveVout });
        const expected = [
            { script: buyerBox.pkScript, txid: tradeTxid, assetId: audited.assets[pick] },
            { script: creatorBox.pkScript, txid: creatorBoxTxid, assetId: otherClaim.assetId },
        ];
        await Promise.all(expected.map(({ script, txid, assetId }) => waitFor(async () => {
            const { vtxos } = await chain.indexer.getVtxos({ scripts: [hex.encode(script)] });
            return vtxos.some((v) => v.txid === txid && v.value === Number(CARRIER_SATS)
                && v.assets?.some((a) => a.assetId === assetId && a.amount === 1n));
        }, 12_000, "the funded claim box")));
        await refreshOffers([offer.id]);
        update({ phase: "watching" });
        return round;
    } catch (error) {
        if (!pendingTxid) throw error;
        throw new Error(`The demo could not confirm transaction ${pendingTxid}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
        await Promise.allSettled(wallets.map((wallet) => wallet.dispose()));
    }
}