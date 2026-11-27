// Builds ESM, CJS and type declarations with plain tsc, no bundler.
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
rmSync("dist", { recursive: true, force: true });
execFileSync(process.execPath, [tsc, "-p", "tsconfig.esm.json"], { stdio: "inherit" });
execFileSync(process.execPath, [tsc, "-p", "tsconfig.cjs.json"], { stdio: "inherit" });
mkdirSync("dist/esm", { recursive: true });
mkdirSync("dist/cjs", { recursive: true });
writeFileSync("dist/esm/package.json", '{"type":"module"}\n');
writeFileSync("dist/cjs/package.json", '{"type":"commonjs"}\n');
