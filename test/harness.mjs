// Test harness: starts a local Hardhat node (Shanghai hardfork, no network access needed),
// compiles with solc-js, and provides deploy/snapshot helpers.
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { ethers } from "ethers";
import { compile } from "../scripts/compile.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const PORT = 8599;
export const RPC = `http://127.0.0.1:${PORT}`;
let node;

export function artifact(name) {
  return JSON.parse(fs.readFileSync(path.join(root, "build", `${name}.json`), "utf8"));
}

export async function startNode() {
  compile({ quiet: true });
  node = spawn("npx", ["hardhat", "node", "--hostname", "127.0.0.1", "--port", String(PORT)], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  node.stderr.on("data", () => {});
  const provider = new ethers.JsonRpcProvider(RPC, 31337, { staticNetwork: ethers.Network.from(31337), batchMaxCount: 1 });
  for (let i = 0; i < 80; i++) {
    try {
      await provider.getBlockNumber();
      return provider;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error("hardhat node did not start");
}

export function stopNode() {
  if (node) node.kill("SIGTERM");
}

export async function deploy(name, signer, ...args) {
  const a = artifact(name);
  const f = new ethers.ContractFactory(a.abi, a.bytecode, signer);
  const c = await f.deploy(...args);
  await c.waitForDeployment();
  return c;
}

export const snapshot = (provider) => provider.send("evm_snapshot", []);
export const revert = (provider, id) => provider.send("evm_revert", [id]);
export async function increaseTime(provider, seconds) {
  await provider.send("evm_increaseTime", [seconds]);
  await provider.send("evm_mine", []);
}
export async function now(provider) {
  return BigInt((await provider.getBlock("latest")).timestamp);
}
