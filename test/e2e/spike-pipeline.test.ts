import { describe, expect, it } from "vitest";
import { arkade, timelockToSequence } from "@arkade-os/sdk";
import { buildArkadeTx, hasPrevArkTx, submitArkadeTx, type Network } from "../../src/core/arkadeTx.js";
import {
    arkProvider,
    connectArkade,
    expectCovenantRejection,
    faucet,
    indexerProvider,
    loadArtifact,
    newWallet,
    randomP2TR,
    spendableAt,
    waitFor,
} from "./env.js";

describe("compiler artifact pipeline", () => {
    it("validates a compiled covenant at the integrated signer and resumes finalization", { timeout: 180_000 }, async () => {
        const program = arkade.programFromArtifact(loadArtifact("spike_pay"), { singleOperatorKey: true });
        const ark = await connectArkade();
        const net: Network = { ark: arkProvider, indexer: indexerProvider, checkpoint: ark.checkpoint };
        const owner = await newWallet();
        const recipient = randomP2TR();
        const contract = ark.contract(program, {
            owner: await owner.identity.xOnlyPublicKey(),
            recipient: recipient.slice(2),
            maxFee: 0n,
            exit: BigInt(timelockToSequence({ type: "seconds", value: 512n })),
        });

        await faucet(await owner.wallet.getAddress(), 30_000);
        await waitFor(async () => (await owner.wallet.getBalance()).available >= 30_000, { what: "faucet" });
        await owner.wallet.send({ address: contract.address, amount: 20_000 });
        const [coin] = await waitFor(async () => {
            const v = await spendableAt(contract.pkScript);
            return v.length > 0 && v;
        }, { what: "contract funding" });
        expect(coin!.value).toBe(20_000);

        const build = (
            script: Uint8Array, value: bigint, change?: { script: Uint8Array; amount: bigint },
        ) => buildArkadeTx(net, [{ kind: "covenant", coin: coin!, contract, fn: "forward" }], [
            { script, amount: value }, ...(change ? [change] : []),
        ]);
        await expectCovenantRejection(build(randomP2TR(), 20_000n).then((tx) => submitArkadeTx(net, tx)), "wrong recipient");
        await expectCovenantRejection(
            build(recipient, 19_000n, { script: randomP2TR(), amount: 1_000n }).then((tx) => submitArkadeTx(net, tx)),
            "underpayment",
        );

        const built = await build(recipient, 20_000n);
        expect(hasPrevArkTx(built, 0)).toBe(true);
        expect(built.signerInputs).toEqual([]);
        let pending: { txid: string; checkpoints: string[] } | undefined;
        await expect(submitArkadeTx(net, built, undefined, (proof) => {
            pending = proof;
            throw new Error("simulate interruption after recording checkpoints");
        })).rejects.toThrow("simulate interruption");
        expect(pending?.txid).toBe(built.arkTx.id);
        expect(await spendableAt(recipient)).toHaveLength(0);

        await arkProvider.finalizeTx(pending!.txid, pending!.checkpoints);
        const [paid] = await waitFor(async () => {
            const v = await spendableAt(recipient);
            return v.length > 0 && v;
        }, { what: "recipient output" });
        expect(paid!.txid).toBe(built.arkTx.id);
        expect(paid!.value).toBe(20_000);
        await owner.wallet.dispose();
    });
});
