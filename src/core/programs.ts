import { arkade } from "@arkade-os/sdk";

export type Program = ReturnType<typeof arkade.programFromArtifact>;
export type ContractArtifact = Parameters<typeof arkade.programFromArtifact>[0];

const sources = new WeakMap<Program, ContractArtifact>();
export const artifactFor = (program: Program) => sources.get(program);

// The SDK rewrites operator-key leaves at instantiation and may return a new program object.
export function instantiate(ark: arkade.Arkade, program: Program, args: Record<string, Uint8Array | bigint>) {
    const contract = ark.contract(program, args);
    const artifact = artifactFor(program);
    if (artifact) sources.set(contract.program, artifact);
    return contract;
}

export function exitSequence(seconds: bigint): bigint {
    if (seconds < 512n || seconds % 512n || seconds / 512n > 65535n) throw new Error("invalid seconds exit delay");
    return (1n << 22n) | (seconds / 512n);
}

export function loadProgram(artifact: ContractArtifact): Program {
    const current = Boolean(artifact.codeHash);
    const program = arkade.programFromArtifact(artifact, { singleOperatorKey: current });
    if (current) sources.set(program, artifact);
    else for (const fn of Object.values(program.functions)) {
        const csv = fn.tapscript.csv;
        if (csv && typeof csv.value === "string") fn.tapscript.csv = { type: "seconds", value: csv.value };
    }
    return program;
}
