import { CovenantRenewalExecutor } from "../../packages/executor/src/index.js";
import type { Contract } from "../core/market.js";
import { artifactFor } from "../core/programs.js";
import type { Config } from "./config.js";

type Watch = { state: "pending" | "active" | "failed"; next: number };
type Remote = Pick<CovenantRenewalExecutor, "ensure" | "ensureOfferSettlement">;

export class Delegations {
    private watches = new Map<string, Watch>();
    private seen = new Set<string>();
    private outstanding = 0;

    static from(cfg: Config) {
        if (!cfg.EXECUTOR_URL || !cfg.EXECUTOR_ADMIN_URL) return;
        return new Delegations(new CovenantRenewalExecutor({ url: cfg.EXECUTOR_URL, registryUrl: cfg.EXECUTOR_ADMIN_URL }), cfg.RENEW_THRESHOLD_SECONDS);
    }

    constructor(private remote: Remote, private window: number) {}

    watch(id: string, derive: () => Contract, log: (msg: string, extra?: Record<string, unknown>) => void, settle = false) {
        this.seen.add(id);
        const previous = this.watches.get(id);
        if (previous && previous.next > Date.now()) return;
        if (this.outstanding >= 8) {
            if (!previous) this.watches.set(id, { state: "pending", next: 0 });
            return;
        }
        const watch: Watch = { state: previous?.state ?? "pending", next: Infinity };
        this.watches.set(id, watch);
        this.outstanding++;
        void (async () => {
            try {
                const contract = derive();
                const artifact = artifactFor(contract.program);
                if (!artifact) throw new Error("Missing compiled renewal artifact");
                const result = settle
                    ? await this.remote.ensureOfferSettlement(artifact, contract)
                    : await this.remote.ensure(artifact, contract, { beforeExpirySeconds: this.window });
                if (previous?.state !== "active") log("executor watch active", { id, delegation: result.id });
                watch.state = "active";
                watch.next = Date.now() + 300_000;
            } catch (error) {
                watch.state = "failed";
                watch.next = Date.now() + 15_000;
                log("executor watch unavailable", { id, reason: error instanceof Error ? error.name : "unavailable" });
            } finally {
                this.outstanding--;
            }
        })();
    }

    finishPass() {
        for (const id of this.watches.keys()) if (!this.seen.has(id)) this.watches.delete(id);
        this.seen.clear();
    }

    health() {
        const rows = [...this.watches.values()];
        const count = (state: Watch["state"]) => rows.filter(w => w.state === state).length;
        return {
            ok: !count("failed"),
            detail: `${count("active")} active, ${count("pending")} pending, ${count("failed")} failed`,
        };
    }
}
