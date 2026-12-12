import { Transaction, type ArkProvider } from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { describe, expect, it, vi } from "vitest";
import { submitArkadeTx, type BuiltTx, type Network } from "../../../src/core/arkadeTx.js";

const encode = (tx: Transaction) => base64.encode(tx.toPSBT());

function tx(index: number) {
    const script = Uint8Array.of(0x51, 0x20, ...schnorr.getPublicKey(new Uint8Array(32).fill(1)));
    const psbt = new Transaction();
    psbt.addInput({ txid: new Uint8Array(32).fill(1), index, witnessUtxo: { script, amount: 500n } });
    psbt.addOutput({ script, amount: 500n });
    return psbt;
}

function twoStepSpend() {
    const checkpoints = [tx(1), tx(2)];
    const built: BuiltTx = { arkTx: tx(0), checkpoints, signerInputs: [1], usesEmulator: false };
    const submission = {
        arkTxid: built.arkTx.id,
        signedCheckpointTxs: checkpoints.map(encode).reverse(),
        finalArkTx: encode(built.arkTx),
    };
    const ark = {
        submitTx: vi.fn<ArkProvider["submitTx"]>().mockResolvedValue(submission),
        finalizeTx: vi.fn<ArkProvider["finalizeTx"]>().mockResolvedValue(undefined),
    };
    return { built, submission, net: { ark } as unknown as Network, ark };
}

describe("operator checkpoint finalization", () => {
    it("signs only the wallet's checkpoint after matching the server's reordered response", async () => {
        const { built, net, ark, submission } = twoStepSpend();
        const sign = vi.fn(async (cp: Transaction) => cp);
        const record = vi.fn(() => {
            expect(ark.finalizeTx).not.toHaveBeenCalled();
        });
        expect(await submitArkadeTx(net, built, sign, record)).toEqual({ txid: built.arkTx.id });
        expect(sign).toHaveBeenCalledTimes(1);
        expect(sign.mock.calls[0]?.[0].id).toBe(built.checkpoints[1]?.id);
        expect(record).toHaveBeenCalledWith({ txid: built.arkTx.id, checkpoints: submission.signedCheckpointTxs });
        expect(ark.finalizeTx).toHaveBeenCalledWith(built.arkTx.id, submission.signedCheckpointTxs);
    });

    it("rejects an unrelated checkpoint before signing, storing or finalizing", async () => {
        const { built, net, ark, submission } = twoStepSpend();
        ark.submitTx.mockResolvedValue({ ...submission, signedCheckpointTxs: [encode(tx(3)), submission.signedCheckpointTxs[1]!] });
        const sign = vi.fn(async (cp: Transaction) => cp);
        const record = vi.fn();
        await expect(submitArkadeTx(net, built, sign, record)).rejects.toThrow(/does not match any submitted checkpoint/);
        expect(sign).not.toHaveBeenCalled();
        expect(record).not.toHaveBeenCalled();
        expect(ark.finalizeTx).not.toHaveBeenCalled();
    });

    it("rejects a checkpoint signer that changes the transaction", async () => {
        const { built, net, ark } = twoStepSpend();
        const record = vi.fn();
        await expect(submitArkadeTx(net, built, async () => tx(3), record)).rejects.toThrow("checkpoint signer changed the transaction");
        expect(record).not.toHaveBeenCalled();
        expect(ark.finalizeTx).not.toHaveBeenCalled();
    });
});
