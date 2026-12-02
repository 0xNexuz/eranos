// Deploy Eranos. Refuses to run unless preflight passes. Testnet only.
//   PRIVATE_KEY=0x... node scripts/deploy.mjs
// Env: PRIVATE_KEY (required), RPC, TOKEN, CHAIN_ID, SKIP_PREFLIGHT=1 (not recommended)
// The key is read from the environment only and never written to disk.
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { compile } from "./compile.mjs";
import { AEVUM, artifact, preflight, printPreflight, root, makeProvider } from "./lib.mjs";

const rpc = process.env.RPC ?? AEVUM.rpc;
const token = process.env.TOKEN ?? AEVUM.tusd8;
const chainId = Number(process.env.CHAIN_ID ?? AEVUM.chainId);
if (!process.env.PRIVATE_KEY) { console.error("Set PRIVATE_KEY (a throwaway testnet key)."); process.exit(2); }

const provider = makeProvider(rpc, chainId);
const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

compile({ quiet: true });
if (!process.env.SKIP_PREFLIGHT) {
  const report = await preflight(provider, { token, chainId });
  printPreflight(report);
  if (!report.ok) { console.error("\nRefusing to deploy: preflight failed."); process.exit(1); }
}

const bal = await provider.getBalance(wallet.address);
console.log(`\ndeployer ${wallet.address} gas balance ${ethers.formatEther(bal)}`);
if (bal === 0n) { console.error("Deployer has no gas token (tQDAY). Use https://faucet.qday.info"); process.exit(1); }

const a = artifact("Eranos");
const factory = new ethers.ContractFactory(a.abi, a.bytecode, wallet);
const c = await factory.deploy(token);
const rcpt = await c.deploymentTransaction().wait();
const address = await c.getAddress();
const out = {
  contract: "Eranos", address, token, chainId, deployer: wallet.address,
  txHash: rcpt.hash, blockNumber: rcpt.blockNumber, gasUsed: rcpt.gasUsed.toString(),
  solc: a.solc, evmVersion: a.evmVersion,
  explorer: `${AEVUM.explorer}/address/${address}`,
};
const dir = path.join(root, "deployments");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `chain-${chainId}.json`), JSON.stringify(out, null, 2));
console.log("\ndeployed:", JSON.stringify(out, null, 2));
console.log(`\nEvidence to cite: creation tx ${rcpt.hash} and ${out.explorer}. Explorer source verification was reported unavailable on Aevum, so link the repo commit in the README.`);
