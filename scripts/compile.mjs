// Compile src/**/*.sol with solc-js (pinned 0.8.23) targeting the Shanghai EVM,
// because Aevum has no Cancun opcodes (reported by other entrants; verify with preflight).
// Output: build/<ContractName>.json with { abi, bytecode, deployedBytecode }.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const solc = require("solc");

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const srcDir = path.join(root, "src");
const outDir = path.join(root, "build");

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".sol") ? [path.join(dir, e.name)] : []
  );
}

export function compile({ quiet = false } = {}) {
  const sources = {};
  for (const f of walk(srcDir)) sources[path.relative(root, f)] = { content: fs.readFileSync(f, "utf8") };

  const input = {
    language: "Solidity",
    sources,
    settings: {
      evmVersion: "shanghai",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  const warnings = (out.errors || []).filter((e) => e.severity !== "error");
  if (!quiet) for (const w of warnings) console.warn("WARN:", w.formattedMessage.trim());
  if (errors.length) {
    for (const e of errors) console.error(e.formattedMessage);
    throw new Error("compilation failed");
  }
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const [file, contracts] of Object.entries(out.contracts)) {
    for (const [name, c] of Object.entries(contracts)) {
      if (!c.evm.bytecode.object) continue; // interfaces
      const artifact = {
        contractName: name,
        source: file,
        solc: solc.version(),
        evmVersion: "shanghai",
        abi: c.abi,
        bytecode: "0x" + c.evm.bytecode.object,
        deployedBytecode: "0x" + c.evm.deployedBytecode.object,
      };
      fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(artifact, null, 2));
      written.push(`${name} (${(c.evm.deployedBytecode.object.length / 2).toFixed(0)} bytes runtime)`);
    }
  }
  if (!quiet) console.log(`solc ${solc.version()} -> build/: ${written.join(", ")}`);
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) compile();
