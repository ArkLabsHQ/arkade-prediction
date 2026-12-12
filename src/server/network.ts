import {
    EsploraProvider,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    MnemonicIdentity,
    RestArkProvider,
    RestEmulatorProvider,
    RestIndexerProvider,
    Wallet,
    arkade,
    networks,
    resolveEmulatorPubkey,
} from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { walletParty, type Ctx, type Party } from "../core/actions.js";
import type { Config } from "./config.js";

export interface NetworkHandle {
    ctx: Ctx;
    ark: Awaited<ReturnType<typeof arkade.Arkade.connect>>;
    arkProvider: RestArkProvider;
    indexer: RestIndexerProvider;
    emulator?: RestEmulatorProvider;
    info: Awaited<ReturnType<RestArkProvider["getInfo"]>>;
    emulatorPubkey: string;
    exitDelaySeconds: bigint;
}

export async function connectNetwork(cfg: Config): Promise<NetworkHandle> {
    const arkProvider = new RestArkProvider(cfg.ARK_SERVER_URL);
    const indexer = new RestIndexerProvider(cfg.ARK_SERVER_URL);
    const emulator = cfg.EMULATOR_URL ? new RestEmulatorProvider(cfg.EMULATOR_URL) : undefined;
    const info = await arkProvider.getInfo();
    if (info.network !== cfg.APM_NETWORK) throw new Error(`arkd reports network ${info.network}, configured ${cfg.APM_NETWORK}`);
    if (cfg.ARK_SIGNER_PUBKEY && info.signerPubkey !== cfg.ARK_SIGNER_PUBKEY) {
        throw new Error(`arkd signer ${info.signerPubkey} != pinned ${cfg.ARK_SIGNER_PUBKEY}`);
    }
    const network = networks[cfg.APM_NETWORK];
    const emulatorPubkey = emulator ? resolveEmulatorPubkey(network, cfg.EMULATOR_PUBKEY) : info.signerPubkey;
    if (emulator && (await emulator.getInfo()).signerPubkey !== emulatorPubkey) {
        throw new Error("legacy emulator does not match the pinned key");
    }
    const exitDelaySeconds = BigInt(info.unilateralExitDelay);
    if (exitDelaySeconds < 512n || exitDelaySeconds % 512n !== 0n) {
        throw new Error(`unilateral exit delay ${exitDelaySeconds} is not a seconds-based multiple of 512`);
    }
    const ark = await arkade.Arkade.connect({ arkade: arkProvider, emulator, indexer, network, emulatorPubkey });
    const net = { ark: arkProvider, emulator, indexer, checkpoint: ark.checkpoint };
    return { ctx: { ark, net, indexer }, ark, arkProvider, indexer, emulator, info, emulatorPubkey, exitDelaySeconds };
}

export async function partyFromMnemonic(cfg: Config, mnemonic: string): Promise<{ party: Party; wallet: Wallet }> {
    const identity = MnemonicIdentity.fromMnemonic(mnemonic, { isMainnet: false });
    const wallet = await Wallet.create({
        identity,
        arkProvider: new RestArkProvider(cfg.ARK_SERVER_URL),
        indexerProvider: new RestIndexerProvider(cfg.ARK_SERVER_URL),
        walletMode: "static",
        onchainProvider: new EsploraProvider(cfg.ESPLORA_URL),
        storage: { walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository() },
        settlementConfig: false,
    });
    return { party: await walletParty(wallet, identity), wallet };
}

export const keyHex = (b: Uint8Array) => hex.encode(b);
