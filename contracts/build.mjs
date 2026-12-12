import { CompileError, compile } from "@arkade-os/sdk/compiler";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { PythPro, RedStone } from "../packages/spellbook/index.mjs";

const compilerVersion = "0.2.0";
const root = new URL("./", import.meta.url);
const src = new URL("src/", root);
const artifacts = new URL("artifacts/", root);
const zk = new URL("../test/fixtures/zk/", root);
const check = process.argv.includes("--check");
const spells = { ...PythPro.files, ...RedStone.files };
const readSource = (dir, filename) => readFileSync(new URL(filename, dir), "utf8").replaceAll("\r\n", "\n");
const marketVault = readSource(src, "market_vault.ark");
const oracles = "pubkey[3] oracles,";
if (marketVault.split(oracles).length !== 2) throw new Error("market_vault.ark must declare one Schnorr oracle array");

const sources = [
    ...readdirSync(src).filter((entry) => entry.endsWith(".ark")).map((entry) => [entry, readSource(src, entry), artifacts]),
    ["market_vault_anykey.ark", marketVault.replace(oracles, "bytes[3] oracles,"), artifacts],
    ...["sp1_groth16.ark", "zk_market_vault.ark"].map((entry) => [entry, readSource(zk, entry), zk]),
];

const stable = ({ updatedAt, ...artifact }) => artifact;
const built = [];
for (const [entry, source, output] of sources) {
    try {
        const { artifact, diagnostics } = await compile(
            { entry, files: { [entry]: source, ...spells } },
            { singleOperatorKey: true, debug: false },
        );
        if (artifact.compiler.version !== compilerVersion) throw new Error(`expected arkadec ${compilerVersion}`);
        const file = new URL(entry.replace(/\.ark$/, ".json"), output);
        built.push({ artifact, file, entry });
        if (process.argv.includes("--diagnostics")) {
            for (const diagnostic of diagnostics) console.error(`${entry}: ${diagnostic.message}`);
        }
    } catch (error) {
        if (error instanceof CompileError) {
            for (const diagnostic of error.diagnostics) console.error(`${entry}: ${diagnostic.message}`);
        }
        throw error;
    }
}

for (const { artifact, file, entry } of built) {
    if (!check) writeFileSync(file, JSON.stringify(artifact, null, 2) + "\n");
    if (!isDeepStrictEqual(stable(JSON.parse(readFileSync(file, "utf8"))), stable(artifact))) {
        console.error(`${entry}: committed artifact differs from compiled output`);
        process.exitCode = 1;
    } else console.log(`${entry}: ${artifact.codeHash}`);
}
