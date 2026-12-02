// UI flow test: drives web/index.html in jsdom against the LOCAL chain, the MOCK token and a local board,
// with a stand-in EIP-1193 wallet that forwards to the test node. It checks the page logic, not MetaMask itself.
//   npm run test:ui
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { startNode, stopNode, deploy } from "./harness.mjs";
import { createBoard } from "../server/board.mjs";
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const assert = (c, m) => { if (!c) { console.error("FAIL:", m); failures++; } else console.log("ok  :", m); };
let failures = 0;
const provider = await startNode();
const RPC = provider._getConnection().url;
const accounts = await provider.send("eth_accounts", []);
const [A, B] = [accounts[1], accounts[2]];
const deployer = await provider.getSigner(0);
const token = await deploy("MockTUSD8", deployer);
const eranos = await deploy("Eranos", deployer, await token.getAddress());
await (await token.mint(B, 5_000_000n)).wait();
const board = createBoard({ token: await token.getAddress(), eranos: await eranos.getAddress(), chainId: 31337 });
await new Promise((r) => board.server.listen(0, "127.0.0.1", r));
const boardUrl = `http://127.0.0.1:${board.server.address().port}`;

const html = fs.readFileSync(`${root}/web/index.html`, "utf8");
const code = /<script type="module">([\s\S]*?)<\/script>/.exec(html)[1]
  .replace('from "ethers"', `from "${root}/node_modules/ethers/lib.esm/index.js"`)
  .replace('"../sdk/pledge.mjs"', `"${root}/sdk/pledge.mjs"`)
  .replace('"../sdk/select.mjs"', `"${root}/sdk/select.mjs"`)
  .replace('id: 44005, hex: "0xabe5"', 'id: 31337, hex: "0x7a69"')
  .replace('rpc: "https://rpc-test.qday.info"', `rpc: "${RPC}"`);
const dom = new JSDOM(html.replace(/<script[\s\S]*?<\/script>/g, ""), { url: `http://localhost/web/?eranos=${await eranos.getAddress()}&board=${encodeURIComponent(boardUrl)}` });
const w = dom.window;
let current = A; const listeners = {};
let id = 0;
w.ethereum = {
  on: (ev, fn) => { (listeners[ev] ??= []).push(fn); },
  request: async ({ method, params = [] }) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [current];
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const j = await r.json();
    if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; e.data = j.error.data; throw e; }
    return j.result;
  },
};
w.Element.prototype.scrollIntoView = () => {};
const realFetch = fetch;
Object.assign(globalThis, { window: w, document: w.document, location: w.location, localStorage: w.localStorage });
globalThis.fetch = (u, init) => (String(u).startsWith("http") ? realFetch(u, init) : Promise.reject(new Error("relative fetch in test")));
const tmp = `${root}/.ui-under-test.mjs`; fs.writeFileSync(tmp, code);
const $ = (i) => w.document.getElementById(i);
const status = () => $("status").textContent;
const until = async (fn, what, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 50)); } console.error("TIMEOUT waiting for", what, "| status:", status()); failures++; return false; };
try {
  await import(pathToFileURL(tmp).href);
  await until(() => /No campaigns yet/.test($("list").textContent), "empty list before connecting (read-only RPC)");
  assert(/No campaigns yet/.test($("list").textContent), "campaign list loads without a wallet");
  assert($("create").disabled, "create is disabled until connected");

  $("connect").click();
  await until(() => /Connected to Aevum/.test(status()), "connect");
  assert($("who").textContent.toLowerCase().includes(A.slice(0, 6).toLowerCase()), "shows connected account A");

  $("title").value = "Borehole"; $("desc").value = "Ward 4"; $("goal").value = "5"; $("days").value = "1";
  $("create").click();
  await until(() => /Campaign 1 created/.test(status()), "create");
  assert($("c-title").textContent === "Borehole", "campaign title rendered");
  assert(!$("settle").disabled, "creator may settle before the deadline");
  await until(() => /#1\s+Borehole/.test($("list").textContent), "list refresh after create");
  assert(/#1\s+Borehole/.test($("list").textContent), "list shows the new campaign");

  // settle with no pledges -> message, nothing sent
  $("settle").click();
  await until(() => /No signed pledges yet/.test(status()), "empty settle message");

  // switch to backer B
  current = B; listeners.accountsChanged?.forEach((f) => f([B]));
  await until(() => $("who").textContent.toLowerCase().includes(B.slice(0, 6).toLowerCase()), "account switch to B");
  await until(() => $("settle").disabled, "settle disabled for non-creator");
  assert($("settle").disabled && $("cancel").disabled, "backer cannot settle or cancel before the deadline");
  $("amount").value = "3"; $("pledge").click();
  await until(() => /Pledge of 3 tUSD8 signed/.test(status()), "pledge 3");
  assert(/3\.0 tUSD8 signed from 1 pledge/.test($("c-nums").textContent), "progress shows the signed pledge from the board");
  assert((await token.balanceOf(B)) === 5_000_000n, "signing moved no money");
  assert(/Withdraw/.test($("mine").textContent), "backer sees a withdraw button");

  // creator tries to settle short of goal
  current = A; listeners.accountsChanged?.forEach((f) => f([A]));
  await until(() => $("who").textContent.toLowerCase().includes(A.slice(0, 6).toLowerCase()) && !$("settle").disabled, "back to A");
  $("settle").click();
  await until(() => /Not enough valid pledges: 3\.0 of 5\.0/.test(status()), "short settle explains the shortfall");
  assert((await token.balanceOf(B)) === 5_000_000n, "short settle moved nothing");

  current = B; listeners.accountsChanged?.forEach((f) => f([B]));
  await until(() => $("who").textContent.toLowerCase().includes(B.slice(0, 6).toLowerCase()) && !$("pledge").disabled, "B again");
  $("amount").value = "2"; $("pledge").click();
  await until(() => /Pledge of 2 tUSD8 signed/.test(status()), "pledge 2");

  current = A; listeners.accountsChanged?.forEach((f) => f([A]));
  await until(() => $("who").textContent.toLowerCase().includes(A.slice(0, 6).toLowerCase()) && !$("settle").disabled, "A again");
  $("settle").click();
  await until(() => /Funded: every pledge/.test(status()), "settle");
  assert(/View transaction/.test(status()) && $("status").querySelector("a")?.href.includes("/tx/0x"), "status keeps the transaction link after settling");
  assert($("c-state").textContent === "Funded" && $("c-time").hidden, "funded chip shown, countdown hidden");
  assert(/Settlement receipt/.test($("c-receipt").textContent), "receipt row shown on the campaign");
  assert((await token.balanceOf(A)) === 5_000_000n && (await token.balanceOf(B)) === 0n, "creator received 5, backer paid 5");
  assert($("pledge").disabled && $("settle").disabled, "closed campaign: pledge and settle disabled");
  await until(() => /Funded/.test($("list").textContent), "list refresh");
  assert(/Funded/.test($("list").textContent), "list shows Funded");

  // fresh visitor without stored receipt: lookup from logs
  w.localStorage.clear(); $("load").click();
  await until(() => /Settlement receipt/.test($("c-receipt").textContent), "receipt from chain logs");
  assert(!/Withdraw/.test($("mine").textContent), "no withdraw button on a closed campaign");

  // Two installed wallets announce themselves (EIP-6963): the visitor must be offered a choice.
  const fake = (account) => ({ on() {}, request: (a) => (a.method === "eth_requestAccounts" || a.method === "eth_accounts" ? Promise.resolve([account]) : w.ethereum.request(a)) });
  const announce = (uuid, name, account, icon) => w.dispatchEvent(new w.CustomEvent("eip6963:announceProvider", { detail: { info: { uuid, name, icon, rdns: "test." + uuid }, provider: fake(account) } }));
  announce("one", "Wallet One", A, "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>");
  announce("two", "Wallet Two", B, "https://example.com/remote-icon.png");
  $("connect").click();
  await until(() => !$("wallets").hidden, "wallet picker opens");
  const opts = [...$("wallet-list").querySelectorAll("button")];
  assert(opts.length === 2 && /Wallet One/.test(opts[0].textContent) && /Wallet Two/.test(opts[1].textContent), "picker lists both installed wallets");
  assert(opts[0].querySelector("img") && !opts[1].querySelector("img"), "inline icons are shown, remote icon URLs are not loaded");
  opts[1].click();
  await until(() => /with Wallet Two/.test(status()), "connect through the chosen wallet");
  assert($("wallets").hidden && $("who").textContent.toLowerCase().includes(B.slice(0, 6).toLowerCase()), "connected with the wallet that was picked");
} catch (e) { console.error("CRASH", e); failures++; }
finally { fs.rmSync(tmp, { force: true }); board.server.close(); stopNode(); }
console.log(failures ? `\n${failures} FAILURE(S)` : "\nUI flow: all checks passed");
process.exit(failures ? 1 : 0);
