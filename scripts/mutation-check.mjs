// Mutation check: break one safety property at a time and confirm the test suite notices.
// A test suite that cannot fail proves nothing. Run: node scripts/mutation-check.mjs
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const R = (f) => path.join(root, f);

const mutations = [
  {
    name: "pledge nonce no longer bound to the campaign id",
    edits: [
      { file: "src/Eranos.sol", from: 'abi.encode("ERANOS_PLEDGE_V1", address(this), block.chainid, id, from, salt)', to: 'abi.encode("ERANOS_PLEDGE_V1", address(this), block.chainid, from, salt)' },
      { file: "sdk/pledge.mjs", from: '["string", "address", "uint256", "uint256", "address", "bytes32"],\n      ["ERANOS_PLEDGE_V1", eranos, chainId, campaignId, from, salt]', to: '["string", "address", "uint256", "address", "bytes32"],\n      ["ERANOS_PLEDGE_V1", eranos, chainId, from, salt]' },
    ],
    grep: "attacks on pledges",
    expectFailing: "a pledge for campaign A cannot be redirected into campaign B",
  },
  {
    name: "reentrancy guard removed from settle",
    edits: [{ file: "src/Eranos.sol", from: "function settle(uint256 id, Pledge[] calldata pledges) external nonReentrant {", to: "function settle(uint256 id, Pledge[] calldata pledges) external {" }],
    grep: "hostile token",
    expectFailing: "re-entering settle from inside the token is blocked by the guard",
  },
  {
    name: "goal check removed (pays out even when short)",
    edits: [{ file: "src/Eranos.sol", from: "if (total < c.goal) revert GoalNotMet(total, c.goal);", to: "" }],
    grep: "settlement|attacks|who may",
    expectFailing: "reverts GoalNotMet and moves nothing when pledges fall short",
  },
  {
    name: "creator-only-before-expiry check removed",
    edits: [{ file: "src/Eranos.sol", from: "if (block.timestamp <= c.expiry && msg.sender != c.creator) revert OnlyCreatorBeforeExpiry();", to: "" }],
    grep: "who may settle",
    expectFailing: "before expiry only the creator may settle",
  },
  {
    name: "balance-delta check removed (trusts the token's success signal)",
    edits: [{ file: "src/Eranos.sol", from: "if (IERC20Min(token).balanceOf(address(this)) - balBefore != p.value) revert UnexpectedTokenBehaviour();", to: "" }],
    grep: "hostile token",
    expectFailing: "a token that claims success without moving funds makes settle revert",
  },
  {
    name: "settle window / status check removed (allows replay on a funded campaign)",
    edits: [{ file: "src/Eranos.sol", from: "if (c.status != Status.Open) revert NotOpen();\n        if (block.timestamp > uint256(c.expiry) + SETTLE_GRACE)", to: "if (block.timestamp > uint256(c.expiry) + SETTLE_GRACE)" }],
    grep: "attacks|campaign creation",
    expectFailing: "a funded campaign cannot be settled twice",
  },
];

const originals = new Map();
const read = (f) => (originals.has(f) ? originals.get(f) : (originals.set(f, fs.readFileSync(R(f), "utf8")), originals.get(f)));
const restore = () => { for (const [f, c] of originals) fs.writeFileSync(R(f), c); };
process.on("exit", restore);
process.on("SIGINT", () => { restore(); process.exit(130); });

let allCaught = true;
for (const m of mutations) {
  let applied = true;
  for (const e of m.edits) {
    const src = read(e.file);
    if (!src.includes(e.from)) { applied = false; console.log(`SKIP (pattern not found): ${m.name}`); break; }
    fs.writeFileSync(R(e.file), src.replace(e.from, e.to));
  }
  if (!applied) { restore(); allCaught = false; continue; }
  const r = spawnSync("npx", ["mocha", "test/eranos.test.mjs", "--timeout", "120000", "--exit", "-g", m.grep], { cwd: root, encoding: "utf8" });
  restore();
  spawnSync("pkill", ["-f", "hardhat node"]);
  const out = r.stdout + r.stderr;
  const failing = /(\d+) failing/.exec(out)?.[1] ?? "0";
  const caughtTarget = out.includes(m.expectFailing) && /\d+\) /.test(out);
  const caught = Number(failing) > 0;
  if (!caught) allCaught = false;
  console.log(`${caught ? "CAUGHT " : "MISSED "} [${failing} failing] ${m.name}${caughtTarget ? "  (target test failed as expected)" : ""}`);
}
console.log(allCaught ? "\nAll mutations were caught by the suite." : "\nSome mutations were NOT caught or could not be applied.");
process.exit(allCaught ? 0 : 1);
