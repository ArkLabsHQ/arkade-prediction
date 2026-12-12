import { arkade } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadProgram, type ContractArtifact } from "../../../src/core/programs.js";

// Output keys captured from SDK 0.4.78 with the fixture keys and constructor values below.
const legacyOutputs = {
    "buy_offer.v1": "5c6a05ece35eacf01ac4149c621138c354efa7615c33460ae82ea80c928a26e6",
    "buy_offer.v2": "c388d1c60c47723cc9161e32dbbb2069468b5920d5c8a0fc7916a55188005cc3",
    "claim_box.v2": "42df9ddfeebabd07867a0709bc7a00f8bd79ea39fca8789885e7b0c760f52a14",
    "market_vault.v1": "ec7107cf576f7de15b3913184a383ab49cc5d778f0c12691783b7576c0b3eae2",
    "market_vault.v2": "241517fded7c21fc33673a00a8b67f926e7c8e8bcb2b3c6c295f3a150f6db7ad",
    "market_vault_anykey.v1": "5e31eec5dcc6806369b07e58c5e8726da3e84d95f36f3b22a3b91ca9004ccfc8",
    "market_vault_anykey.v2": "0a96e0e881b3d2d88f984ea547b288218e71553cf9051181decf7f297807bae1",
    "price_vault.v1": "6f81a78495c94016ec8fba32a7169c2632f607942cd4e6a60199bcf3f87b5f90",
    "price_vault.v2": "9d1a84410efaa26a854db656c463b440b30e6ab37964cef20cb3b53f1d9372c2",
    "pyth_updown_vault.v1": "c1c7a440a4383a316f290a40b4afcd4d44f6310d61f1647722773970b04da5f6",
    "pyth_updown_vault.v2": "fc28d6eae10cad72dd4f69563a8b4a491b5bb6be1a5d2f94cd765b720f003c7d",
    "resolved_vault.v1": "87adfea9194e0623508541137375ef9cc9e6282a1848af2ca21acf741c46234d",
    "resolved_vault.v2": "fef84fcf8a7e19733988dfe4fa1303cc236d7134ec5d30b73d32d5ac9e86860b",
    "sell_offer.v1": "128563bc6c8e5ca6d5c2766fff825474dee5a1086a421de88b29aa1f126080a8",
    "sell_offer.v2": "4ba6a989d267ee9fe59fce91566ed0b407ee9e8dd214c4284b7eb4c20b5620b9",
    "updown_vault.v1": "98f7908815f446120b3bb3b7401a3b269b2270874f42301659f7da50d22e48c9",
    "updown_vault.v2": "eeeaab591dab5718305cf3f227a42d1581c9958e4e9a52ad163f1ca58374f770",
};

function fixtureKey(n: number) {
    const secret = new Uint8Array(32);
    secret[31] = n;
    return schnorr.getPublicKey(secret);
}

describe("legacy covenant recovery", () => {
    const operatorKey = fixtureKey(1);
    const emulatorKey = fixtureKey(2);
    const owner = fixtureKey(3);
    const oracleKey = Uint8Array.from([0x10, 0x02, ...fixtureKey(4)]);

    it.each(Object.entries(legacyOutputs))("derives the funded output of %s", (name, outputKey) => {
        const path = new URL(`../../../contracts/legacy/${name}.json`, import.meta.url);
        const artifact = JSON.parse(readFileSync(path, "utf8")) as ContractArtifact;
        const program = loadProgram(artifact);
        const args = Object.fromEntries((program.params ?? []).map(({ name, type }, index) => {
            if (name === "server" || name === "operatorKey") return [name, operatorKey];
            if (name === "exit") return [name, 512n];
            if (type === "pubkey") return [name, owner];
            if (type === "int") return [name, BigInt(index + 1)];
            if (type === "bytes") return [name, oracleKey];
            return [name, new Uint8Array(32).fill(index + 1)];
        }));
        const script = new arkade.ArkadeProgramScript(program, args, { operatorKey, emulatorKey });
        expect(hex.encode(script.pkScript)).toBe(`5120${outputKey}`);
    });
});
