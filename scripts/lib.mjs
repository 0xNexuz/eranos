// Shared helpers for the CLI scripts. No secrets are read from files; keys come from env only.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { ethers } from "ethers";

// Node 20+ races IPv4 and IPv6 with a 250 ms cut-off per attempt. On a slow link (or WSL without IPv6) every
// attempt is abandoned and the request fails with an empty AggregateError. Use plain IPv4-first connections.
net.setDefaultAutoSelectFamily?.(false);

export const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

export const AEVUM = {
  chainId: 44005,
  rpc: "https://rpc-test.qday.info",
  explorer: "https://explorer-test.qday.info",
  tusd8: "0x456569838f1d43009A91ebA4263147Afd7233483",
};

/**
 * JSON-RPC provider for slow or flaky links: each request gives up after 20 s and read requests are retried.
 * Sending a signed transaction is never retried here (a lost reply does not mean the transaction was lost).
 */
class PatientProvider extends ethers.JsonRpcProvider {
  async _send(payload) {
    const list = Array.isArray(payload) ? payload : [payload];
    const isWrite = list.some((p) => p.method === "eth_sendRawTransaction");
    const tries = isWrite ? 1 : 4;
    for (let i = 1; ; i++) {
      try {
        return await super._send(payload);
      } catch (e) {
        if (i >= tries) throw e;
        process.stderr.write(`  (network: ${list[0].method} attempt ${i} failed${e?.code ? " " + e.code : ""}, retrying)\n`);
        await new Promise((r) => setTimeout(r, 1500 * i));
      }
    }
  }
}

export function makeProvider(rpc, chainId) {
  const req = new ethers.FetchRequest(rpc);
  req.timeout = 20000;
  return new PatientProvider(req, chainId, { staticNetwork: ethers.Network.from(chainId), batchMaxCount: 1 });
}

export const artifact = (name) => JSON.parse(fs.readFileSync(path.join(root, "build", `${name}.json`), "utf8"));

const ERC20_VIEW = [
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function decimals() view returns (uint8)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function balanceOf(address) view returns (uint256)",
];

// Addresses other entrants reported as present/absent on Aevum. We do not trust them: we check.
const WELL_KNOWN = {
  "EntryPoint v0.7 (ERC-4337)": "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  "CREATE2 deterministic deployer": "0x4e59b44847b379578588920cA78FbF26c0B4956C",
  "Multicall3": "0xcA11bde05977b3631167028862bE2a173976CA11",
  "ERC-8004 Identity Registry (mainnet vanity)": "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  "ERC-8004 Reputation Registry (mainnet vanity)": "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63",
  "ERC-8004 Identity Registry (testnet vanity)": "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  "ERC-8004 Reputation Registry (testnet vanity)": "0x8004B663056A597Dffe9eCcC1965A193B7388713",
};

const sel = (sig) => ethers.id(sig).slice(2, 10);
const SELECTORS = {
  "receiveWithAuthorization(v,r,s)": sel("receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"),
  "receiveWithAuthorization(bytes sig)": sel("receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)"),
  "transferWithAuthorization(v,r,s)": sel("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"),
  "cancelAuthorization(v,r,s)": sel("cancelAuthorization(address,bytes32,uint8,bytes32,bytes32)"),
  "authorizationState(address,bytes32)": sel("authorizationState(address,bytes32)"),
  "permit (EIP-2612)": sel("permit(address,address,uint256,uint256,uint8,bytes32,bytes32)"),
};

/** Decodes Error(string) revert data when possible. */
function reason(data) {
  try {
    if (data.startsWith("0x08c379a0")) return `"${ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + data.slice(10))[0]}"`;
  } catch {}
  return `data ${data.slice(0, 18)}...`;
}

/** eth_call helper: reports whether the call reverted and whether any revert data came back. */
async function probeCall(provider, to, data, from) {
  try {
    await provider.call({ to, data, from });
    return { reverted: false, data: "0x" };
  } catch (e) {
    const d = [e.data, e.error?.data, e.error?.data?.data, e.info?.error?.data, e.info?.error?.data?.data].find((x) => typeof x === "string" && x.startsWith("0x"));
    return { reverted: true, data: d ?? "0x" };
  }
}

/** Read-only checks of the live chain and token. Returns { checks: [{name, status, detail}], ok }. */
export const formatCheck = (c) => `${c.status.padEnd(5)} ${c.name}${c.detail ? "  --  " + c.detail : ""}`;

export async function preflight(provider, { token = AEVUM.tusd8, chainId = AEVUM.chainId, onCheck } = {}) {
  const checks = [];
  const add = (name, status, detail = "") => {
    const c = { name, status, detail };
    checks.push(c);
    onCheck?.(c);
  };

  // Ask the node itself; a provider pinned to a static network would only echo what we told it.
  const liveChainId = BigInt(await provider.send("eth_chainId", []));
  add("chain id", liveChainId === BigInt(chainId) ? "PASS" : "FAIL", `got ${liveChainId}, expected ${chainId}`);
  const block = await provider.getBlock("latest");
  add("RPC live", block ? "PASS" : "FAIL", block ? `block ${block.number}, gas limit ${block.gasLimit}` : "no block");

  const code = await provider.getCode(token);
  add("token has code", code !== "0x" ? "PASS" : "FAIL", `${token} (${(code.length - 2) / 2} bytes)`);
  if (code === "0x") return { checks, ok: false, gasLimit: block?.gasLimit };

  // If the token is a proxy, the selectors live in the implementation. Check the common layouts:
  // EIP-1967, the legacy ZeppelinOS slot (used by USDC-style FiatTokenProxy), and an EIP-1167 minimal proxy.
  let scanCode = code;
  const slots = {
    "EIP-1967": "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
    "legacy ZeppelinOS (FiatTokenProxy style)": ethers.id("org.zeppelinos.proxy.implementation"),
  };
  const impls = [];
  for (const [kind, slot] of Object.entries(slots)) {
    const raw = await provider.getStorage(token, slot).catch(() => "0x");
    if (raw && raw.length >= 42 && BigInt(raw) !== 0n) impls.push({ kind, addr: ethers.getAddress("0x" + raw.slice(-40)) });
  }
  const m1167 = code.toLowerCase().match(/^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/);
  if (m1167) impls.push({ kind: "EIP-1167 minimal proxy", addr: ethers.getAddress("0x" + m1167[1]) });
  for (const { kind, addr } of impls) {
    const implCode = await provider.getCode(addr);
    if (implCode === "0x") continue;
    scanCode += implCode.slice(2);
    add("proxy detected", "INFO", `${kind} implementation ${addr} (${(implCode.length - 2) / 2} bytes)`);
  }

  const c = new ethers.Contract(token, ERC20_VIEW, provider);
  const get = async (fn) => c[fn]().catch(() => null);
  const [name, version, decimals, domainSep] = await Promise.all([get("name"), get("version"), get("decimals"), get("DOMAIN_SEPARATOR")]);
  add("decimals == 6", decimals === 6n ? "PASS" : "FAIL", `got ${decimals}`);
  add("name / version readable", name && version ? "PASS" : "WARN", `name=${name} version=${version}`);
  if (name && version && domainSep) {
    const computed = ethers.TypedDataEncoder.hashDomain({ name, version, chainId, verifyingContract: token });
    add("EIP-712 domain separator matches (name, version, chainId, token)", computed === domainSep ? "PASS" : "FAIL",
      computed === domainSep ? `name=${name} version=${version}` : `computed ${computed} != on-chain ${domainSep}`);
  } else add("EIP-712 domain separator", "WARN", "DOMAIN_SEPARATOR() not readable; pass the domain manually to the SDK");

  const present = Object.fromEntries(Object.entries(SELECTORS).map(([k, v]) => [k, scanCode.toLowerCase().includes(v)]));
  const rv = present["receiveWithAuthorization(v,r,s)"], rb = present["receiveWithAuthorization(bytes sig)"];
  add("receiveWithAuthorization selector in bytecode (v,r,s overload; necessary, NOT sufficient: a caller also contains it)", rv ? "PASS" : "WARN", `selector 0x${SELECTORS["receiveWithAuthorization(v,r,s)"]}${rv ? "" : " not found in the code scanned (unknown proxy layout?); the call probe below decides"}`);

  // Call probe. Control first: does this RPC surface revert data at all? (Other entrants report Aevum's RPC may not.)
  const rnd = ethers.Wallet.createRandom().address;
  const iface = new ethers.Interface([
    "function transfer(address,uint256)",
    "function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
  ]);
  const ctrl = await probeCall(provider, token, iface.encodeFunctionData("transfer", [rnd, 10n ** 30n]), rnd);
  const probe = await probeCall(
    provider, token,
    iface.encodeFunctionData("receiveWithAuthorization", [rnd, rnd, 1n, 0n, 2n ** 255n, ethers.ZeroHash, 27, ethers.ZeroHash, ethers.ZeroHash]),
    ethers.Wallet.createRandom().address
  );
  const ctrlWorks = ctrl.reverted && ctrl.data !== "0x";
  if (ctrlWorks && probe.reverted && probe.data !== "0x") add("receiveWithAuthorization call probe", "PASS", `reverts with ${reason(probe.data)} (function exists and rejects a bad call); control transfer reverts with ${reason(ctrl.data)}`);
  else if (ctrlWorks && probe.reverted) add("receiveWithAuthorization call probe", "FAIL", "reverts with empty data while a control call returns revert data: the function is likely NOT implemented");
  else if (ctrlWorks && !probe.reverted) add("receiveWithAuthorization call probe", "WARN", "call did not revert; token may have a catch-all fallback");
  else add("receiveWithAuthorization call probe", "WARN", "INCONCLUSIVE: control call returned no revert data (RPC hides it, or this is not an ERC-20). Final proof = one real 1-pledge settle: BACKERS=1 node scripts/demo.mjs");
  add("receiveWithAuthorization present (bytes overload: smart-wallet pledges)", rb ? "PASS" : "WARN", rb ? "" : "smart-wallet / ERC-1271 pledges will not work; EOA pledges unaffected");
  add("cancelAuthorization present (backer can withdraw a pledge)", present["cancelAuthorization(v,r,s)"] ? "PASS" : "WARN", "");
  add("authorizationState present", present["authorizationState(address,bytes32)"] ? "PASS" : "WARN", "");
  add("transferWithAuthorization present (info)", present["transferWithAuthorization(v,r,s)"] ? "INFO" : "INFO", String(present["transferWithAuthorization(v,r,s)"]));
  add("permit present (info)", "INFO", String(present["permit (EIP-2612)"]));

  for (const [label, addr] of Object.entries(WELL_KNOWN)) {
    const k = await provider.getCode(addr);
    add(`present: ${label}`, "INFO", k === "0x" ? "NO CODE" : `${(k.length - 2) / 2} bytes`);
  }

  const must = checks.filter((x) => ["chain id", "token has code", "decimals == 6"].includes(x.name) || x.name.startsWith("EIP-712 domain separator matches"));
  const probeLine = checks.find((x) => x.name === "receiveWithAuthorization call probe");
  const unproven = probeLine?.status !== "PASS";
  // The function must be evidenced by the bytecode scan or by a passing call probe (a proxy can hide the bytecode).
  const hasReceive = rv || probeLine?.status === "PASS";
  if (!hasReceive) add("receiveWithAuthorization evidence", "FAIL", "neither the bytecode scan nor the call probe shows the function");
  return { checks, ok: must.every((x) => x.status === "PASS") && probeLine?.status !== "FAIL" && hasReceive, unproven, gasLimit: block?.gasLimit, tokenMeta: { name, version } };
}

export function printPreflight(report, { summaryOnly = false } = {}) {
  if (!summaryOnly) for (const c of report.checks) console.log(formatCheck(c));
  console.log(report.ok ? "\nPREFLIGHT: PASS (all must-have checks)" : "\nPREFLIGHT: FAIL (see FAIL lines above)");
  if (report.ok && report.unproven) console.log("NOTE: the call probe was inconclusive. Treat receiveWithAuthorization support as UNPROVEN until one real 1-pledge settle succeeds.");
}
