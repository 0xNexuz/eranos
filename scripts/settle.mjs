// Settle a campaign from collected signed pledges. Simulates first; only sends if it would succeed.
//   PRIVATE_KEY=0x... ERANOS=0x... CAMPAIGN=1 BOARD_URL=http://127.0.0.1:8787 node scripts/settle.mjs
//   (or PLEDGES_FILE=pledges.json instead of BOARD_URL; smart-wallet pledges must come from a file)
import fs from "node:fs";
import { ethers } from "ethers";
import { AEVUM, artifact, makeProvider } from "./lib.mjs";
import { deserializePledge } from "../sdk/pledge.mjs";
import { selectFundable } from "../sdk/select.mjs";

const TOKEN_READS = ["function balanceOf(address) view returns (uint256)", "function authorizationState(address,bytes32) view returns (bool)"];

/** Core logic, exported so tests and the demo use exactly what the CLI uses. */
export async function settleFromPledges({ signer, eranos, campaignId, pledges, log = console.log }) {
  const c = new ethers.Contract(eranos, artifact("Eranos").abi, signer);
  const info = await c.getCampaign(campaignId);
  log(`campaign ${campaignId}: goal ${ethers.formatUnits(info.goal, 6)} tUSD8, status ${["None", "Open", "Funded", "Cancelled"][Number(info.status)]}`);
  if (Number(info.status) !== 1) throw new Error("campaign is not Open");
  // Pick pledges that can actually be collected (funded, unused, in their time window), largest first.
  const provider = signer.provider, token = new ethers.Contract(await c.token(), TOKEN_READS, provider);
  const { chainId } = await provider.getNetwork();
  const { batch, total, dropped } = await selectFundable({
    pledges, eranos, chainId, campaignId: BigInt(campaignId), max: Number(await c.MAX_PLEDGES()),
    now: BigInt((await provider.getBlock("latest")).timestamp),
    balanceOf: (a) => token.balanceOf(a), authorizationState: (a, n) => token.authorizationState(a, n),
  });
  const skipped = dropped.expired + dropped.used + dropped.unfunded + dropped.overLimit;
  if (skipped) log(`left out ${skipped} pledge(s): ${dropped.unfunded} not covered by the backer's balance, ${dropped.used} used or withdrawn, ${dropped.expired} outside their time window, ${dropped.overLimit} over the ${await c.MAX_PLEDGES()}-pledge limit`);
  if (!batch.length) throw new Error(`goal not met: 0.0 of ${ethers.formatUnits(info.goal, 6)} tUSD8 would settle. Nothing was sent.`);
  void total;
  try {
    await c.settle.staticCall(campaignId, batch); // dry run: reverts exactly as the real call would
  } catch (e) {
    const err = c.interface.parseError(e.data ?? e.error?.data ?? e.info?.error?.data ?? "0x");
    if (err?.name === "GoalNotMet") {
      const [collected, goal] = err.args;
      throw new Error(`goal not met: ${ethers.formatUnits(collected, 6)} of ${ethers.formatUnits(goal, 6)} tUSD8 would settle. Nothing was sent.`);
    }
    throw new Error(`simulation reverted: ${err?.name ?? e.shortMessage ?? e.message}. Nothing was sent.`);
  }
  const tx = await c.settle(campaignId, batch);
  const rc = await tx.wait();
  const funded = rc.logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "CampaignFunded");
  log(`settled in tx ${rc.hash}: raised ${ethers.formatUnits(funded.args.raised, 6)} tUSD8 from ${funded.args.pledgesAccepted} pledge(s), gas ${rc.gasUsed}`);
  return { hash: rc.hash, raised: funded.args.raised, accepted: funded.args.pledgesAccepted, gasUsed: rc.gasUsed };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const { PRIVATE_KEY, ERANOS, CAMPAIGN, BOARD_URL, PLEDGES_FILE, RPC = AEVUM.rpc, CHAIN_ID = String(AEVUM.chainId) } = process.env;
  if (!PRIVATE_KEY || !ERANOS || !CAMPAIGN) { console.error("Set PRIVATE_KEY, ERANOS, CAMPAIGN and BOARD_URL or PLEDGES_FILE"); process.exit(2); }
  const provider = makeProvider(RPC, Number(CHAIN_ID));
  const signer = new ethers.Wallet(PRIVATE_KEY, provider);
  let raw;
  if (PLEDGES_FILE) raw = JSON.parse(fs.readFileSync(PLEDGES_FILE, "utf8"));
  else if (BOARD_URL) raw = await (await fetch(`${BOARD_URL}/campaigns/${CAMPAIGN}/pledges`)).json();
  else { console.error("Need BOARD_URL or PLEDGES_FILE"); process.exit(2); }
  try {
    await settleFromPledges({ signer, eranos: ERANOS, campaignId: BigInt(CAMPAIGN), pledges: raw.map(deserializePledge) });
  } catch (e) { console.error(e.message); process.exit(1); }
}
