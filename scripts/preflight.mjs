// Read-only. Verifies the live chain and tUSD8 match what Eranos assumes. Run this first.
//   node scripts/preflight.mjs
// Env (optional): RPC, TOKEN, CHAIN_ID
import { ethers } from "ethers";
import { AEVUM, preflight, printPreflight, formatCheck, makeProvider } from "./lib.mjs";

const rpc = process.env.RPC ?? AEVUM.rpc;
const token = process.env.TOKEN ?? AEVUM.tusd8;
const chainId = Number(process.env.CHAIN_ID ?? AEVUM.chainId);

const provider = makeProvider(rpc, chainId);
console.log(`Checking ${rpc} (each line appears as soon as it is known; a slow network only makes this slower)...`);
try {
  const report = await preflight(provider, { token, chainId, onCheck: (c) => console.log(formatCheck(c)) });
  printPreflight(report, { summaryOnly: true });
  if (report.gasLimit) {
    console.log(`\nBlock gas limit ${report.gasLimit}. Local settle(100 pledges) cost ~4.5M gas with the MOCK token; the real token will differ,`);
    console.log("so measure one real settle and lower MAX_PLEDGES in your demo if needed.");
  }
  process.exit(report.ok ? 0 : 1);
} catch (e) {
  // Node reports a failed connection as an AggregateError with an empty message, so dig for the real cause.
  const inner = e?.errors ?? e?.cause?.errors ?? e?.error?.errors ?? [];
  const detail = [e?.shortMessage, e?.message, e?.code, e?.cause?.code, ...inner.map((x) => `${x.code ?? ""} ${x.address ?? ""}:${x.port ?? ""}`.trim())]
    .filter(Boolean)
    .join(" | ");
  console.error("preflight could not run:", detail || String(e));
  console.error(`Could not reach ${rpc}. This is usually the network (WSL, VPN or a weak connection), not the project.`);
  console.error("Try: NODE_OPTIONS=--dns-result-order=ipv4first npm run preflight");
  process.exit(2);
}
