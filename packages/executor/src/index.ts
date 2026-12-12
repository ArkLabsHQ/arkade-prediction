import { ExecutorRequestError, RestExecutorProvider, type ExecutorDelegation, type arkade } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { ScriptNum } from "@scure/btc-signer";

export { traceRenewals } from "./history.js";

type Artifact = arkade.CompilerArtifact;
type Contract = Pick<arkade.ArkadeContract, "address" | "pkScript" | "args" | "program">;
type Provider = Pick<RestExecutorProvider, "getDelegation" | "getTemplate" | "registerDelegation">;
type Registry = Pick<RestExecutorProvider, "registerArtifact" | "registerTemplate">;
type Action = "renew" | "settle";
type TemplateRegistration = { id: Promise<string>; checkedAt: number };

export interface RenewalExecutorOptions {
    url: string;
    registryUrl: string;
    timeoutMs?: number;
}

export interface RenewalOptions {
    beforeExpirySeconds: number;
    signal?: AbortSignal;
}

const serviceParams = new Set(["operatorKey", "OPERATOR_EXIT_DELAY"]);
const scalarTypes = new Set(["pubkey", "signature", "bytes", "bytes20", "bytes32", "asset", "int", "bool"]);
const scriptNum = ScriptNum();
const maxDurationSeconds = 9_223_372_036;
const templateCheckMs = 5 * 60_000;

function hasNativeCovenant(artifact: Artifact, action: Action): boolean {
    const fn = artifact.functions.find(({ name }) => name === action);
    const leaf = fn?.leaves.find(({ name }) => name === action);
    return !!fn?.arkade && fn.arkade.inputs.length === 0 &&
        leaf?.asm.length === 2 && leaf.asm[0] === `<OPERATOR_KEY:${action}>` && leaf.asm[1] === "OP_CHECKSIG" &&
        artifact.functions.every(({ leaves }) => leaves.every(({ asm }) =>
            asm.every((token) => !token.startsWith("<EMULATOR_KEY:"))));
}

export function supportsCovenantRenewal(artifact: Artifact): boolean {
    return hasNativeCovenant(artifact, "renew");
}

export function supportsOfferSettlement(artifact: Artifact): boolean {
    return (artifact.contractName === "BuyOffer" || artifact.contractName === "SellOffer") &&
        artifact.constructorInputs.some(({ name, type }) => name === "makerProgram" && type === "bytes32") &&
        hasNativeCovenant(artifact, "settle");
}

function constructorFields(contract: Contract): arkade.InputDef[] {
    return (contract.program.params ?? [])
        .filter(({ name }) => !serviceParams.has(name))
        .sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
}

function encodeValue({ name, type }: arkade.InputDef, value: Contract["args"][string] | undefined): string {
    if (type === "int" || type === "bool") {
        if (typeof value !== "bigint" && (typeof value !== "number" || !Number.isSafeInteger(value))) {
            throw new Error(`Invalid executor integer argument ${name}`);
        }
        const n = BigInt(value);
        const max = type === "bool" ? 1n : BigInt(Number.MAX_SAFE_INTEGER);
        const min = type === "bool" ? 0n : -max;
        if (n < min || n > max) throw new Error(`Executor argument ${name} is out of range`);
        return hex.encode(scriptNum.encode(n));
    }
    if (!(value instanceof Uint8Array)) throw new Error(`Missing executor byte argument ${name}`);
    if (type === "pubkey" && value.length === 32) return `02${hex.encode(value)}`;
    return hex.encode(value);
}

function templateType(action: Action) {
    return action === "renew" ? "proof" : "virtual";
}

function buildTemplate(artifactId: string, fields: arkade.InputDef[], action: Action) {
    const variables: Record<string, string> = action === "renew" ? { renewal_window: "int" } : {};
    const args = Object.fromEntries(fields.map(({ name, type }, index) => {
        if (!scalarTypes.has(type)) throw new Error(`Unsupported executor argument type ${type} for ${name}`);
        const key = `arg_${index}`;
        variables[key] = type;
        return [name, `<${key}>`];
    }));
    return {
        format: "template/v1",
        type: templateType(action),
        variables,
        inputs: [{
            name: "funds",
            contract: { definition: { artifact: artifactId }, arguments: args },
            spend: { function: action, leaf: action },
        }],
        outputs: [{
            name: action === "renew" ? "renewed" : "payout",
            value: { from: "funds" },
            locking: action === "renew" ? { from: "funds" } : `5120${args.makerProgram}`,
            assets: [{ from: "funds" }],
        }],
        delegation: { schedule: { funds: action === "renew" ?
            { before_expiry_seconds: "<renewal_window>" } : { immediate: true } } },
    };
}

function sameVariables(a: Record<string, string>, b: Record<string, string>): boolean {
    return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) => b[key] === value);
}

export class CovenantRenewalExecutor {
    private readonly provider: Provider;
    private readonly registry: Registry;
    private readonly templates = {
        renew: new WeakMap<Artifact, TemplateRegistration>(),
        settle: new WeakMap<Artifact, TemplateRegistration>(),
    };
    private readonly timeoutMs: number;

    constructor(
        options: RenewalExecutorOptions,
        provider: Provider = new RestExecutorProvider(options.url),
        registry: Registry = new RestExecutorProvider(options.registryUrl),
    ) {
        this.provider = provider;
        this.registry = registry;
        this.timeoutMs = options.timeoutMs ?? 10_000;
    }

    async ensure(artifact: Artifact, contract: Contract, options: RenewalOptions): Promise<ExecutorDelegation> {
        if (!supportsCovenantRenewal(artifact) || artifact.contractName !== contract.program.name) {
            throw new Error(`Artifact ${artifact.contractName} has no supported native renewal leaf`);
        }
        const window = options.beforeExpirySeconds;
        if (!Number.isSafeInteger(window) || window <= 0 || window > maxDurationSeconds) {
            throw new Error("Executor renewal window is out of range");
        }
        return this.ensureWatch(artifact, contract, "renew", options.signal, window);
    }

    async ensureOfferSettlement(
        artifact: Artifact, contract: Contract, options: { signal?: AbortSignal } = {},
    ): Promise<ExecutorDelegation> {
        if (!supportsOfferSettlement(artifact) || artifact.contractName !== contract.program.name) {
            throw new Error(`Artifact ${artifact.contractName} has no supported native offer settlement leaf`);
        }
        const expiry = contract.args.expiresAt;
        if ((typeof expiry !== "number" && typeof expiry !== "bigint") ||
            expiry <= 0 || expiry > Math.floor(Date.now() / 1000)) {
            throw new Error("Executor settlement can be registered only after offer expiry");
        }
        return this.ensureWatch(artifact, contract, "settle", options.signal);
    }

    private async ensureWatch(
        artifact: Artifact, contract: Contract, action: Action, abort?: AbortSignal, window?: number,
    ): Promise<ExecutorDelegation> {
        abort?.throwIfAborted();
        const fields = constructorFields(contract);
        const variables: Record<string, string> = Object.fromEntries(
            fields.map((field, index) => [`arg_${index}`, encodeValue(field, contract.args[field.name])]),
        );
        if (window !== undefined) variables.renewal_window = hex.encode(scriptNum.encode(BigInt(window)));

        const templateId = await this.template(artifact, fields, action);
        const signal = () => this.signal(abort);
        const existing = await this.provider.getDelegation(contract.address, { signal: signal() }).then(
            ({ delegation }) => delegation,
            (error: unknown) => {
                if (error instanceof ExecutorRequestError && error.status === 404) return undefined;
                throw error;
            },
        );
        if (existing?.status === "active") {
            if (existing.templateId === templateId || action === "renew") {
                this.verify(existing, contract, templateId, variables);
                return existing;
            }
            const renewalWindow = existing.variables.renewal_window;
            if (!renewalWindow || !supportsCovenantRenewal(artifact)) {
                throw new Error(`Executor returned a conflicting delegation for ${contract.address}`);
            }
            const renewalId = await this.registerTemplate(artifact, fields, "renew", false);
            this.verify(existing, contract, renewalId, { ...variables, renewal_window: renewalWindow });
        }
        if (existing?.status === "cancelled") {
            throw new Error(`Executor delegation ${existing.id} is cancelled for ${contract.address}`);
        }

        try {
            const delegation = await this.provider.registerDelegation(templateId, variables, { signal: signal() });
            this.verify(delegation, contract, templateId, variables);
            return delegation;
        } catch (error) {
            if (error instanceof ExecutorRequestError && error.status === 404) this.templates[action].delete(artifact);
            throw error;
        }
    }

    private verify(
        delegation: ExecutorDelegation, contract: Contract, templateId: string, variables: Record<string, string>,
    ): void {
        const input = delegation.inputs[0];
        if (delegation.status !== "active" || delegation.templateId !== templateId ||
            (delegation.expiresAt !== undefined && delegation.expiresAt !== 0) ||
            !sameVariables(variables, delegation.variables) || delegation.inputs.length !== 1 ||
            input?.onchain || input?.script !== hex.encode(contract.pkScript) || input.address !== contract.address) {
            throw new Error(`Executor returned a conflicting delegation for ${contract.address}`);
        }
    }

    private template(artifact: Artifact, fields: arkade.InputDef[], action: Action): Promise<string> {
        const cache = this.templates[action];
        const cached = cache.get(artifact);
        if (cached && Date.now() - cached.checkedAt < templateCheckMs) return cached.id;
        const checked = cached
            ? cached.id.then((id) => this.checkTemplate(id, artifact, fields, action))
            : this.registerTemplate(artifact, fields, action);
        const id = checked.catch((error: unknown) => {
            cache.delete(artifact);
            throw error;
        });
        cache.set(artifact, { id, checkedAt: Date.now() });
        return id;
    }

    private async checkTemplate(id: string, artifact: Artifact, fields: arkade.InputDef[], action: Action): Promise<string> {
        const stored = await this.provider.getTemplate(id, { signal: this.signal() }).catch((error: unknown) => {
            if (error instanceof ExecutorRequestError && error.status === 404) return undefined;
            throw error;
        });
        if (!stored) return this.registerTemplate(artifact, fields, action);
        if (stored.id !== id || stored.status !== "active" || stored.type !== templateType(action)) {
            throw new Error(`Executor template ${id} is inactive or mismatched`);
        }
        return id;
    }

    private async registerTemplate(
        artifact: Artifact, fields: arkade.InputDef[], action: Action, requireActive = true,
    ): Promise<string> {
        const registered = await this.registry.registerArtifact(artifact, { signal: this.signal() });
        const document = buildTemplate(registered.id, fields, action);
        const template = await this.registry.registerTemplate(document, { signal: this.signal() });
        if (template.type !== document.type || (requireActive && template.status !== "active") ||
            template.artifactIds.length !== 1 || template.artifactIds[0] !== registered.id) {
            throw new Error(`Executor did not register an active ${action} template for ${artifact.contractName}`);
        }
        return template.id;
    }

    private signal(signal?: AbortSignal): AbortSignal {
        const timeout = AbortSignal.timeout(this.timeoutMs);
        return signal ? AbortSignal.any([signal, timeout]) : timeout;
    }
}
