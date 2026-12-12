import { CovenantRenewalExecutor } from "../../packages/executor/src/index.js";
import type { Contract } from "../core/market.js";
import { artifactFor } from "../core/programs.js";
import type { Config } from "./config.js";

type Watch = { state: "pending" | "active" | "failed"; next: number };
type Remote = Pick<CovenantRenewalExecutor, "ensure" | "ensureOfferSettlement">;
type WatchLog = (msg: string, extra?: Record<string, unknown>) => void;

export class Delegations {
    private watches = new Map<string, Watch>();
    private seen = new Set<string>();
    private renewals = new Map<string, () => Promise<void>>();
    private settlements = new Map<string, () => Promise<void>>();
    private outstanding = 0;

    static from(cfg: Config) {
        if (!cfg.EXECUTOR_URL || !cfg.EXECUTOR_ADMIN_URL) return;
        return new Delegations(new CovenantRenewalExecutor({ url: cfg.EXECUTOR_URL, registryUrl: cfg.EXECUTOR_ADMIN_URL }), cfg.RENEW_THRESHOLD_SECONDS);
    }

    constructor(private remote: Remote, private window: number) {}

    watch(id: string, derive: () => Contract, log: WatchLog, settle = false) {
        this.seen.add(id);
        const previous = this.watches.get(id);
        if (previous && previous.next > Date.now()) return;
        const watch: Watch = { state: previous?.state ?? "pending", next: Infinity };
        this.watches.set(id, watch);
        const queue = settle ? this.settlements : this.renewals;
        queue.set(id, async () => {
            try {
                const contract = derive();
                const artifact = artifactFor(contract.program);
                if (!artifact) throw new Error("Missing compiled renewal artifact");
                const result = settle
                    ? await this.remote.ensureOfferSettlement(artifact, contract)
                    : await this.remote.ensure(artifact, contract, { beforeExpirySeconds: this.window });
                if (this.watches.get(id) !== watch) return;
                watch.state = "active";
                watch.next = Date.now() + 300_000;
                if (previous?.state !== "active") log("executor watch active", { id, delegation: result.id });
            } catch (error) {
                if (this.watches.get(id) !== watch) return;
                watch.state = "failed";
                watch.next = Date.now() + 15_000;
                log("executor watch unavailable", { id, reason: error instanceof Error ? error.name : "unavailable" });
            }
        });
    }

    finishPass() {
        for (const id of this.watches.keys()) {
            if (this.seen.has(id)) continue;
            this.watches.delete(id);
            this.renewals.delete(id);
            this.settlements.delete(id);
        }
        this.seen.clear();
        this.drain();
    }

    private drain() {
        while (this.outstanding < 8) {
            const queue = this.settlements.size ? this.settlements : this.renewals;
            const job = queue.entries().next().value;
            if (!job) return;
            const [id, run] = job;
            queue.delete(id);
            this.outstanding++;
            void run().finally(() => {
                this.outstanding--;
                this.drain();
            });
        }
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
