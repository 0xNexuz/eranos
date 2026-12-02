// End-to-end demo flow on any chain where Eranos is deployed (Aevum testnet or the local test node):
// create a campaign -> N fresh backers (ZERO gas balance) sign pledges -> post to the board ->
// creator settles -> print explorer links. Backers never send a transaction.
//   PRIVATE_KEY=0x... ERANOS=0x... BACKERS=3 PLEDGE=1 node scripts/demo.mjs
// The funder (PRIVATE_KEY) must hold tUSD8 (faucet) and gas; it seeds each fresh backer with tUSD8 only.
import { ethers } from "ethers";
import { AEVUM, artifact, makeProvider } from "./lib.mjs";
import { settleFromPledges } from "./settle.mjs";
import { signPledge, tokenDomain, toUnits, fromUnits, serializePledge } from "../sdk/pledge.mjs";

export async function runDemo({ signer, eranos, token, chainId, backers = 3, pledgeEach = "1", boardUrl, domain, explorer = AEVUM.explorer, log = console.log }) {
  const provider = signer.provider;
  const c = new ethers.Contract(eranos, artifact("Eranos").abi, signer);
  const t = new ethers.Contract(token, ["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], signer);
  domain = domain ?? tokenDomain({ chainId, token });
  const each = toUnits(pledgeEach);
  const goal = each * BigInt(backers); // exactly reachable only if every backer pledges
  const now = BigInt((await provider.getBlock("latest")).timestamp);
  const expiry = now + 3600n;

  const created = await (await c.createCampaign(goal, expiry, "ipfs://eranos-demo")).wait();
  const id = created.logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "CampaignCreated").args.id;
  log(`campaign ${id} created (goal ${fromUnits(goal)} tUSD8) tx ${created.hash}`);

  const wallets = Array.from({ length: backers }, () => ethers.Wallet.createRandom());
  for (const w of wallets) await (await t.transfer(w.address, each)).wait(); // tUSD8 only: backers hold no native gas
  log(`seeded ${backers} fresh backers with ${pledgeEach} tUSD8 each; their gas balance stays 0`);

  const pledges = [];
  for (const w of wallets) {
    const { pledge } = await signPledge({ signer: w, domain, eranos, campaignId: id, value: each, validBefore: expiry + 3n * 86400n });
    if (boardUrl) {
      const r = await fetch(`${boardUrl}/pledges`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ campaignId: id.toString(), pledge: serializePledge(pledge) }) });
      if (!r.ok) throw new Error(`board rejected pledge: ${(await r.json()).error}`);
    }
    pledges.push(pledge);
  }
  log(`${backers} signed pledges collected${boardUrl ? " on the board" : ""}; nothing has moved on-chain yet`);
  const before = await t.balanceOf(await signer.getAddress());

  const fetched = boardUrl
    ? (await (await fetch(`${boardUrl}/campaigns/${id}/pledges`)).json()).map((p) => ({ ...p, value: BigInt(p.value), validAfter: BigInt(p.validAfter), validBefore: BigInt(p.validBefore) }))
    : pledges;
  const res = await settleFromPledges({ signer, eranos, campaignId: id, pledges: fetched, log });
  const after = await t.balanceOf(await signer.getAddress());
  log(`creator received ${fromUnits(after - before)} tUSD8`);
  log(`explorer: ${explorer}/tx/${res.hash}`);
  return { id, wallets, goal, ...res, creatorGain: after - before };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const { PRIVATE_KEY, ERANOS, TOKEN = AEVUM.tusd8, RPC = AEVUM.rpc, CHAIN_ID = String(AEVUM.chainId), BOARD_URL, BACKERS = "3", PLEDGE = "1" } = process.env;
  if (!PRIVATE_KEY || !ERANOS) { console.error("Set PRIVATE_KEY and ERANOS"); process.exit(2); }
  const provider = makeProvider(RPC, Number(CHAIN_ID));
  const signer = new ethers.Wallet(PRIVATE_KEY, provider);
  await runDemo({ signer, eranos: ERANOS, token: TOKEN, chainId: Number(CHAIN_ID), backers: Number(BACKERS), pledgeEach: PLEDGE, boardUrl: BOARD_URL });
}
