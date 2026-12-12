#!/usr/bin/env node
// One entry point for the regtest proof of concept.
//   node scripts/regtest.mjs up     isolated Arkade stack + Executor + app image + attestor
//   node scripts/regtest.mjs stack  provision the isolated Arkade stack and Executor only
//   node scripts/regtest.mjs demo   deterministic end-to-end demo against the running app
//   node scripts/regtest.mjs test   unit tests + regtest e2e suite (LIVE_POLYMARKET=1 / DOCKER_E2E=1 add those)
//   node scripts/regtest.mjs down   stop app containers and the stack (volumes kept)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stackEnv = join(root, "infra", "regtest", "stack.env");
const stackConfig = parseEnv(readFileSync(stackEnv, "utf8"));
const envFile = join(root, ".env.regtest");
const compose = ["compose", "-p", "arkade-prediction-regtest", "-f", "compose.yaml", "-f", "compose.regtest.yaml", "--env-file", envFile];
const local = (port) => `http://127.0.0.1:${port}`;
const arkUrl = local(stackConfig.ARKD_PORT);
const esploraUrl = `${local(stackConfig.MEMPOOL_WEB_PORT)}/api`;
const sh = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" && cmd === "pnpm", ...opts });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}`);
};
const regtest = (cmd) => sh(process.execPath, ["regtest/regtest.mjs", cmd, "--env", stackEnv], { env: { ...process.env, ...stackConfig } });
const get = (url) => fetch(url, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok ? r.json() : undefined).catch(() => undefined);
async function waitFor(probe, error) {
    for (let i = 0; i < 60; i++) {
        if (await probe()) return;
        await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error(error);
}

async function stack() {
    const operator = await get(`${arkUrl}/v1/info`);
    if (operator && operator.network !== "regtest") throw new Error(`Unexpected operator network on ${arkUrl}`);
    if (!operator?.fees?.intentFee?.offchainInput) {
        regtest("start");
    } else console.log("regtest stack already running");
    if (!existsSync(envFile)) {
        writeFileSync(envFile, execFileSync(process.execPath, ["--import", "tsx", "scripts/gen-regtest-env.ts"], { cwd: root, encoding: "utf8" }));
        console.log("generated .env.regtest (regtest-only secrets)");
    }
    const config = parseEnv(readFileSync(envFile, "utf8"));
    const executorUrl = local(process.env.APM_EXECUTOR_PORT ?? config.APM_EXECUTOR_PORT ?? 41782);
    sh("docker", [...compose, "up", "-d", "executor"]);
    const operatorKey = (await get(`${arkUrl}/v1/info`))?.signerPubkey;
    await waitFor(async () => {
        const info = await get(`${executorUrl}/v1/info`);
        return operatorKey && info?.network === "regtest" && info.operatorPubkey === operatorKey;
    }, "Executor did not report the regtest operator key. See the regtest Compose executor logs.");
    return {
        ...process.env,
        APM_ARK_URL: arkUrl,
        APM_ESPLORA_URL: esploraUrl,
        APM_EXECUTOR_URL: executorUrl,
        APM_EXECUTOR_ADMIN_URL: local(process.env.APM_EXECUTOR_ADMIN_PORT ?? config.APM_EXECUTOR_ADMIN_PORT ?? 41783),
        APM_CONTAINER_PREFIX: stackConfig.REGTEST_CONTAINER_PREFIX,
        APM_URL: local(process.env.APM_HTTP_PORT ?? config.APM_HTTP_PORT ?? 41900),
        APM_ADMIN_URL: local(process.env.APM_ADMIN_PORT ?? config.APM_ADMIN_PORT ?? 41901),
    };
}

async function up() {
    const env = await stack();
    sh("docker", [...compose, "up", "-d", "--build"]);
    await waitFor(async () => {
        const ready = await get(`${env.APM_URL}/api/health/ready`);
        return ready?.ok && ready.components?.writer?.ok && ready.components?.oracle?.ok;
    }, "App did not become ready. See the regtest Compose app logs.");
    sh(process.execPath, ["--import", "tsx", "scripts/fund-regtest.ts"], { env });
    console.log(`Prediction markets are ready at ${env.APM_URL}`);
    return env;
}

const commands = {
    up,
    stack,
    down: async () => {
        if (existsSync(envFile)) sh("docker", [...compose, "stop"]);
        regtest("stop");
    },
    demo: async () => {
        const env = await up();
        sh(process.execPath, ["--import", "tsx", "scripts/demo.ts"], { env });
    },
    test: async () => {
        sh("pnpm", ["exec", "tsc", "--noEmit", "-p", "."]);
        sh("pnpm", ["exec", "vitest", "run", "test/unit"]);
        sh(process.execPath, ["--import", "tsx", "src/web/fills.check.ts"]);
        const env = await stack();
        sh("pnpm", ["exec", "vitest", "run", "--config", "vitest.e2e.config.ts"], { env });
    },
};

const cmd = commands[process.argv[2]];
if (!cmd) {
    console.error("usage: node scripts/regtest.mjs up|stack|demo|test|down");
    process.exit(2);
}
cmd().catch((err) => {
    console.error(String(err));
    process.exit(1);
});
