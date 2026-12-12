import { readFileSync } from "node:fs";

function spell(filename) {
    const path = `@arkade-prediction/spellbook/lib/${filename}`;
    const source = readFileSync(new URL(`./lib/${filename}`, import.meta.url), "utf8");
    return { path, files: { [path]: source } };
}

export const RedStone = spell("redstone.ark");
export const PythPro = spell("pyth-pro.ark");
