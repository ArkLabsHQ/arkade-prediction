import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import { attestationMessage, attestorPublicKey, evidenceDigest, signAttestation, type AttestorScheme } from "../../../src/core/attestation.js";
import { verifyCertificate } from "../../../src/core/certificate.js";
import { BINARY_VECTORS, type BinaryOutcome } from "../../../src/core/payout.js";
import type { CertificateJson } from "../../../src/shared/api.js";

function signed(outcome: BinaryOutcome = "yes", scheme: AttestorScheme = "schnorr") {
    const secret = new Uint8Array(32).fill(5);
    const binding = new Uint8Array(32).fill(23);
    const signer = attestorPublicKey(scheme, secret);
    const issuedAt = "2026-01-01T00:00:00.000Z";
    const evidence = evidenceDigest({ note: "The result is final.", outcome, issuedAt });
    const vector = BINARY_VECTORS[outcome];
    const cert: CertificateJson = {
        outcome, issuedAt, sourceBlock: null, signer: hex.encode(signer),
        denominator: String(vector.denominator), numerators: vector.numerators.map(String),
        evidenceDigest: hex.encode(evidence),
        signature: hex.encode(signAttestation(secret, attestationMessage(binding, evidence, vector), scheme)),
    };
    return { terms: { binding, oracleKeys: [signer] }, cert };
}

describe("market certificates", () => {
    it.each([
        ["yes", "schnorr"], ["no", "ecdsa-secp256k1"], ["invalid", "ecdsa-p256"],
    ] as const)("verifies a signed %s certificate from a %s attestor", (outcome, scheme) => {
        const { terms, cert } = signed(outcome, scheme);
        expect(verifyCertificate(terms, cert)).toBe(true);
    });

    it("refuses a signature under a different market binding or attestor", () => {
        const { terms, cert } = signed();
        const other = attestorPublicKey("schnorr", new Uint8Array(32).fill(8));
        expect(verifyCertificate({ ...terms, binding: new Uint8Array(32) }, cert)).toBe(false);
        expect(verifyCertificate({ ...terms, binding: new Uint8Array(31) }, cert)).toBe(false);
        expect(verifyCertificate({ ...terms, oracleKeys: [other] }, cert)).toBe(false);
        expect(verifyCertificate({ ...terms, oracleKeys: [...terms.oracleKeys, other] }, { ...cert, signer: hex.encode(other) })).toBe(false);
    });

    it("refuses modified evidence, payout and signatures", () => {
        const { terms, cert } = signed();
        expect(verifyCertificate(terms, { ...cert, evidenceDigest: "a0".repeat(32) })).toBe(false);
        expect(verifyCertificate(terms, { ...cert, outcome: "no" })).toBe(false);
        expect(verifyCertificate(terms, { ...cert, outcome: "no", numerators: ["0", "1"] })).toBe(false);
        expect(verifyCertificate(terms, { ...cert, denominator: "2" })).toBe(false);
        expect(verifyCertificate(terms, { ...cert, signature: "01".repeat(64) })).toBe(false);
    });

    it("refuses malformed input and noncanonical encodings", () => {
        const { terms, cert } = signed();
        const malformed = [
            null, {}, { ...cert, outcome: "constructor" }, { ...cert, outcome: ["yes"] },
            { ...cert, numerators: "1,0" },
            { ...cert, numerators: [1, 0] }, { ...cert, numerators: ["1,0"] },
            { ...cert, evidenceDigest: cert.evidenceDigest.toUpperCase() },
            { ...cert, evidenceDigest: "x".repeat(64) }, { ...cert, signature: "ab" },
        ];
        for (const value of malformed) expect(verifyCertificate(terms, value as CertificateJson)).toBe(false);
    });
});
