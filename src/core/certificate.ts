import { hex } from "@scure/base";
import type { CertificateJson } from "../shared/api.js";
import { attestationMessage, verifyAttestation } from "./attestation.js";
import type { VaultTerms } from "./market.js";
import { BINARY_VECTORS } from "./payout.js";

export function verifyCertificate(terms: Pick<VaultTerms, "binding" | "oracleKeys">, cert: CertificateJson): boolean {
    if (!cert || typeof cert.outcome !== "string" || !Object.hasOwn(BINARY_VECTORS, cert.outcome)) return false;
    const vector = BINARY_VECTORS[cert.outcome];
    if (cert.denominator !== String(vector.denominator) || !Array.isArray(cert.numerators) ||
        cert.numerators.length !== vector.numerators.length ||
        !vector.numerators.every((amount, i) => cert.numerators[i] === String(amount))) return false;
    if (typeof cert.evidenceDigest !== "string" || !/^[0-9a-f]{64}$/.test(cert.evidenceDigest) ||
        typeof cert.signature !== "string" || !/^[0-9a-f]{128}$/.test(cert.signature)) return false;

    const key = terms.oracleKeys.find(candidate => hex.encode(candidate) === cert.signer);
    if (!key || terms.binding.length !== 32) return false;
    const message = attestationMessage(terms.binding, hex.decode(cert.evidenceDigest), vector);
    return verifyAttestation(hex.decode(cert.signature), key, message);
}
