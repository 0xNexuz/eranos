import { expect } from "chai";
import { ethers } from "ethers";
import { startNode, stopNode, deploy, snapshot, revert, increaseTime, now, artifact } from "./harness.mjs";
import {
  tokenDomain, signPledge, signCancel, pledgeDigest, pledgeNonce, toUnits,
} from "../sdk/pledge.mjs";

const U = toUnits; // human tUSD8 -> 6-decimal base units
const DAY = 86400n;

let provider, deployer, creator, attacker, relayer;
let token, eranos, domain, chainId, eranosAddr, tokenAddr;
let snap;
const gasReport = {};

const newBacker = () => ethers.Wallet.createRandom(); // signing only: backers hold zero native gas

async function expectRevert(promise, name) {
  try {
    await promise;
  } catch (e) {
    const blob = [e.message, e.shortMessage, e.error?.message, e.info?.error?.message, e.error?.data?.message].filter(Boolean).join(" | ");
    const fromMsg = /custom error '(\w+)\(/.exec(blob)?.[1];
    const data = [e.data, e.error?.data, e.error?.data?.data, e.info?.error?.data, e.info?.error?.data?.data].find(
      (d) => typeof d === "string" && d.startsWith("0x") && d.length >= 10
    );
    const fromData = typeof data === "string" && data.length >= 10 ? eranos.interface.parseError(data)?.name : undefined;
    const parsed = e.revert?.name ?? fromData ?? fromMsg;
    if (process.env.DEBUG_REVERT && !parsed) console.log("UNPARSED REVERT:", JSON.stringify({ code: e.code, message: e.message, error: e.error, info: e.info, data: e.data }, (k, v) => (typeof v === "bigint" ? v.toString() : v), 1).slice(0, 1500));
    if (name) expect(parsed ?? e.shortMessage ?? e.message, `revert reason: ${e.shortMessage}`).to.equal(name);
    return e;
  }
  throw new Error(`expected revert${name ? " " + name : ""} but call succeeded`);
}

async function newCampaign({ goal = U(100), duration = 7n * DAY } = {}) {
  const expiry = (await now(provider)) + duration;
  const tx = await eranos.connect(creator).createCampaign(goal, expiry, "ipfs://demo");
  const rc = await tx.wait();
  const id = rc.logs.map((l) => eranos.interface.parseLog(l)).find((l) => l?.name === "CampaignCreated").args.id;
  return { id, expiry, goal };
}

async function pledgeFor(wallet, c, amount, opts = {}) {
  return signPledge({
    signer: wallet, domain, eranos: eranosAddr, campaignId: c.id, value: amount,
    validAfter: opts.validAfter ?? 0n,
    validBefore: opts.validBefore ?? c.expiry + 3n * DAY,
    salt: opts.salt,
  });
}

async function funded(wallet, amount) {
  await (await token.connect(deployer).mint(wallet.address, amount)).wait();
  return wallet;
}

const bal = async (addr) => token.balanceOf(addr);

before(async function () {
  this.timeout(120000);
  provider = await startNode();
  [deployer, creator, attacker, relayer] = await Promise.all([0, 1, 2, 3].map((i) => provider.getSigner(i)));
  chainId = (await provider.getNetwork()).chainId;
  token = await deploy("MockTUSD8", deployer);
  tokenAddr = await token.getAddress();
  eranos = await deploy("Eranos", deployer, tokenAddr);
  eranosAddr = await eranos.getAddress();
  domain = tokenDomain({ chainId, token: tokenAddr });
});
after(() => stopNode());
beforeEach(async () => { snap = await snapshot(provider); });
afterEach(async () => { await revert(provider, snap); });

describe("platform assumptions the tests rely on", () => {
  it("compiles to Shanghai bytecode (no MCOPY 0x5e / TSTORE 0x5d / BLOBHASH 0x49 in executable ops)", () => {
    // Walk opcodes properly so PUSH data is skipped.
    const code = ethers.getBytes(artifact("Eranos").deployedBytecode);
    const banned = new Set([0x5e, 0x5d, 0x5c, 0x49, 0x4a]);
    let i = 0;
    while (i < code.length) {
      const op = code[i];
      expect(banned.has(op), `banned opcode 0x${op.toString(16)} at ${i}`).to.equal(false);
      i += op >= 0x60 && op <= 0x7f ? op - 0x5f + 1 : 1;
    }
  });
  it("mock token uses 6 decimals and the tUSD8/2 domain", async () => {
    expect(await token.decimals()).to.equal(6n);
    expect(await token.name()).to.equal("tUSD8");
    expect(await token.version()).to.equal("2");
  });
  it("constructor rejects a non-contract token", async () => {
    const a = artifact("Eranos");
    const f = new ethers.ContractFactory(a.abi, a.bytecode, deployer);
    await expectRevert(f.deploy(ethers.Wallet.createRandom().address));
  });
});

describe("campaign creation and cancel", () => {
  it("rejects zero goal and bad expiry", async () => {
    const t = await now(provider);
    await expectRevert(eranos.connect(creator).createCampaign(0, t + DAY, ""), "ZeroGoal");
    await expectRevert(eranos.connect(creator).createCampaign(U(1), t - 1n, ""), "BadExpiry");
    await expectRevert(eranos.connect(creator).createCampaign(U(1), t + 400n * DAY, ""), "BadExpiry");
  });
  it("only the creator can cancel; cancelled campaigns cannot settle", async () => {
    const c = await newCampaign();
    await expectRevert(eranos.connect(attacker).cancel(c.id), "NotCreator");
    await (await eranos.connect(creator).cancel(c.id)).wait();
    const b = await funded(newBacker(), U(500));
    const { pledge } = await pledgeFor(b, c, U(100));
    await expectRevert(eranos.connect(creator).settle(c.id, [pledge]), "NotOpen");
    expect(await bal(b.address)).to.equal(U(500)); // untouched
  });
  it("unknown campaign id reverts", async () => {
    await expectRevert(eranos.getCampaign(999), "UnknownCampaign");
  });
});

describe("settlement: happy path and goal check", () => {
  it("pays the creator exactly the pledged total; contract keeps nothing; backers need no gas", async () => {
    const c = await newCampaign({ goal: U(100) });
    const bs = await Promise.all([40, 40, 30].map((a) => funded(newBacker(), U(a + 5))));
    const ps = await Promise.all(bs.map((b, i) => pledgeFor(b, c, U([40, 40, 30][i]))));
    // Signing moved nothing.
    for (let i = 0; i < 3; i++) expect(await bal(bs[i].address)).to.equal(U([40, 40, 30][i] + 5));
    expect(await provider.getBalance(bs[0].address)).to.equal(0n); // backers hold zero native gas

    const before = await bal(await creator.getAddress());
    const tx = await eranos.connect(creator).settle(c.id, ps.map((p) => p.pledge));
    const rc = await tx.wait();
    gasReport.happy3 = rc.gasUsed;

    expect(await bal(await creator.getAddress()) - before).to.equal(U(110));
    expect(await bal(eranosAddr)).to.equal(0n);
    for (let i = 0; i < 3; i++) expect(await bal(bs[i].address)).to.equal(U(5));
    const info = await eranos.getCampaign(c.id);
    expect(info.status).to.equal(2n); // Funded
    expect(info.raised).to.equal(U(110));
  });

  it("reverts GoalNotMet and moves nothing when pledges fall short", async () => {
    const c = await newCampaign({ goal: U(100) });
    const bs = await Promise.all([30, 30].map((a) => funded(newBacker(), U(a))));
    const ps = await Promise.all(bs.map((b) => pledgeFor(b, c, U(30))));
    const e = await expectRevert(eranos.connect(creator).settle(c.id, ps.map((p) => p.pledge)), "GoalNotMet");
    expect(e).to.exist;
    for (const b of bs) expect(await bal(b.address)).to.equal(U(30));
    expect(await bal(eranosAddr)).to.equal(0n);
    expect((await eranos.getCampaign(c.id)).status).to.equal(1n); // still Open
  });

  it("a short campaign can still be funded later by adding pledges (nothing was consumed)", async () => {
    const c = await newCampaign({ goal: U(100) });
    const a = await funded(newBacker(), U(60));
    const b = await funded(newBacker(), U(60));
    const pa = await pledgeFor(a, c, U(60));
    await expectRevert(eranos.connect(creator).settle(c.id, [pa.pledge]), "GoalNotMet");
    const pb = await pledgeFor(b, c, U(60));
    await (await eranos.connect(creator).settle(c.id, [pa.pledge, pb.pledge])).wait();
    expect(await bal(await creator.getAddress())).to.equal(U(120));
  });
});

describe("who may settle, and when", () => {
  it("before expiry only the creator may settle (anti-front-running of subsets)", async () => {
    const c = await newCampaign({ goal: U(50) });
    const b = await funded(newBacker(), U(50));
    const { pledge } = await pledgeFor(b, c, U(50));
    await expectRevert(eranos.connect(attacker).settle(c.id, [pledge]), "OnlyCreatorBeforeExpiry");
  });
  it("after expiry anyone may settle, and proceeds still go to the creator, not the settler", async () => {
    const c = await newCampaign({ goal: U(50), duration: DAY });
    const b = await funded(newBacker(), U(50));
    const { pledge } = await pledgeFor(b, c, U(50));
    await increaseTime(provider, Number(DAY) + 10);
    const attackerBefore = await bal(await attacker.getAddress());
    await (await eranos.connect(attacker).settle(c.id, [pledge])).wait();
    expect(await bal(await attacker.getAddress())).to.equal(attackerBefore);
    expect(await bal(await creator.getAddress())).to.equal(U(50));
  });
  it("the campaign lapses after expiry + grace", async () => {
    const c = await newCampaign({ goal: U(50), duration: DAY });
    const b = await funded(newBacker(), U(50));
    const { pledge } = await pledgeFor(b, c, U(50), { validBefore: c.expiry + 30n * DAY });
    await increaseTime(provider, Number(DAY + 3n * DAY) + 10);
    await expectRevert(eranos.connect(creator).settle(c.id, [pledge]), "SettleWindowClosed");
    expect(await bal(b.address)).to.equal(U(50));
  });
  it("rejects empty and oversized batches", async () => {
    const c = await newCampaign();
    await expectRevert(eranos.connect(creator).settle(c.id, []), "BadBatch");
    const b = await funded(newBacker(), U(1));
    const { pledge } = await pledgeFor(b, c, U(1));
    await expectRevert(eranos.connect(creator).settle(c.id, Array(101).fill(pledge)), "BadBatch");
  });
});

describe("attacks on pledges", () => {
  it("a pledge for campaign A cannot be redirected into campaign B", async () => {
    const A = await newCampaign({ goal: U(50) });
    const B = await newCampaign({ goal: U(50) });
    const b = await funded(newBacker(), U(50));
    const { pledge } = await pledgeFor(b, A, U(50)); // signed for A
    await expectRevert(eranos.connect(creator).settle(B.id, [pledge]), "GoalNotMet"); // skipped: nonce commits to A
    expect(await bal(b.address)).to.equal(U(50));
    await (await eranos.connect(creator).settle(A.id, [pledge])).wait(); // still valid for A
    expect(await bal(await creator.getAddress())).to.equal(U(50));
  });

  it("a funded campaign cannot be settled twice (no replay)", async () => {
    const c = await newCampaign({ goal: U(50) });
    const b = await funded(newBacker(), U(200));
    const { pledge } = await pledgeFor(b, c, U(50));
    await (await eranos.connect(creator).settle(c.id, [pledge])).wait();
    await expectRevert(eranos.connect(creator).settle(c.id, [pledge]), "NotOpen");
    expect(await bal(b.address)).to.equal(U(150));
  });

  it("the same authorization twice in one batch is only counted once", async () => {
    const c = await newCampaign({ goal: U(80) });
    const b = await funded(newBacker(), U(200));
    const { pledge } = await pledgeFor(b, c, U(50));
    await expectRevert(eranos.connect(creator).settle(c.id, [pledge, pledge]), "GoalNotMet");
    expect(await bal(b.address)).to.equal(U(200));
  });

  it("a tampered amount invalidates the signature, so the pledge is skipped", async () => {
    const c = await newCampaign({ goal: U(50) });
    const b = await funded(newBacker(), U(500));
    const { pledge } = await pledgeFor(b, c, U(10));
    await expectRevert(eranos.connect(creator).settle(c.id, [{ ...pledge, value: U(50) }]), "GoalNotMet");
    expect(await bal(b.address)).to.equal(U(500));
  });

  it("a signature from someone else is skipped", async () => {
    const c = await newCampaign({ goal: U(50) });
    const victim = await funded(newBacker(), U(500));
    const thief = newBacker();
    const { pledge } = await pledgeFor(thief, c, U(50));
    await expectRevert(eranos.connect(creator).settle(c.id, [{ ...pledge, from: victim.address }]), "GoalNotMet");
    expect(await bal(victim.address)).to.equal(U(500));
  });

  it("authorizations outside their time window are skipped", async () => {
    const c = await newCampaign({ goal: U(50) });
    const b1 = await funded(newBacker(), U(50));
    const b2 = await funded(newBacker(), U(50));
    const t = await now(provider);
    const expired = await pledgeFor(b1, c, U(50), { validBefore: t - 10n });
    const future = await pledgeFor(b2, c, U(50), { validAfter: t + 10n * DAY });
    await expectRevert(eranos.connect(creator).settle(c.id, [expired.pledge, future.pledge]), "GoalNotMet");
  });

  it("a third party cannot pull a pledge directly on the token (receive is payee-only; signature type differs for transfer)", async () => {
    const c = await newCampaign({ goal: U(50) });
    const b = await funded(newBacker(), U(50));
    const { pledge, nonce } = await pledgeFor(b, c, U(50));
    const sig = ethers.Signature.from(pledge.signature);
    await expectRevert(
      token.connect(attacker).getFunction("receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)")(
        b.address, eranosAddr, pledge.value, pledge.validAfter, pledge.validBefore, nonce, sig.v, sig.r, sig.s
      )
    ); // reverts: caller must be the payee
    await expectRevert(
      token.connect(attacker).transferWithAuthorization(
        b.address, await attacker.getAddress(), pledge.value, pledge.validAfter, pledge.validBefore, nonce, sig.v, sig.r, sig.s
      )
    ); // reverts: bad sig (typehash differs)
    expect(await bal(b.address)).to.equal(U(50));
  });

  it("a backer who drained their balance has the pledge skipped; others still settle if the goal holds", async () => {
    const c = await newCampaign({ goal: U(60) });
    const good1 = await funded(newBacker(), U(40));
    const good2 = await funded(newBacker(), U(40));
    const drained = await funded(newBacker(), U(10)); // pledged 50, only holds 10
    const ps = [await pledgeFor(drained, c, U(50)), await pledgeFor(good1, c, U(40)), await pledgeFor(good2, c, U(40))];
    await (await eranos.connect(creator).settle(c.id, ps.map((p) => p.pledge))).wait();
    expect(await bal(drained.address)).to.equal(U(10));
    expect(await bal(await creator.getAddress())).to.equal(U(80));
  });

  it("a backer can withdraw a pledge before settlement with CancelAuthorization", async () => {
    const c = await newCampaign({ goal: U(50) });
    const b = await funded(newBacker(), U(50));
    const { pledge, nonce } = await pledgeFor(b, c, U(50));
    const cancel = await signCancel({ signer: b, domain, nonce });
    await (await token.connect(relayer).cancelAuthorization(cancel.authorizer, cancel.nonce, cancel.v, cancel.r, cancel.s)).wait();
    await expectRevert(eranos.connect(creator).settle(c.id, [pledge]), "GoalNotMet");
    expect(await bal(b.address)).to.equal(U(50));
  });

  it("smart-wallet (ERC-1271) pledges settle through the bytes-signature overload", async () => {
    const c = await newCampaign({ goal: U(50) });
    const wallet = await deploy("MockERC1271Wallet", deployer);
    const walletAddr = await wallet.getAddress();
    await (await token.connect(deployer).mint(walletAddr, U(50))).wait();
    const salt = ethers.hexlify(ethers.randomBytes(32));
    const validBefore = c.expiry + 3n * DAY;
    const digest = pledgeDigest({ domain, eranos: eranosAddr, campaignId: c.id, from: walletAddr, value: U(50), validBefore, salt });
    await (await wallet.approve(digest)).wait();
    const pledge = { from: walletAddr, value: U(50), validAfter: 0n, validBefore, salt, signature: "0x1234" };
    await (await eranos.connect(creator).settle(c.id, [pledge])).wait();
    expect(await bal(await creator.getAddress())).to.equal(U(50));
    // an unapproved digest for the same wallet is rejected
    const c2 = await newCampaign({ goal: U(1) });
    await (await token.connect(deployer).mint(walletAddr, U(5))).wait();
    const bad = { ...pledge, salt: ethers.hexlify(ethers.randomBytes(32)), value: U(5) };
    await expectRevert(eranos.connect(creator).settle(c2.id, [bad]), "GoalNotMet");
  });

  it("sdk nonce derivation matches the contract", async () => {
    const salt = ethers.hexlify(ethers.randomBytes(32));
    const from = ethers.Wallet.createRandom().address;
    expect(await eranos.pledgeNonce(7, from, salt)).to.equal(
      pledgeNonce({ eranos: eranosAddr, chainId, campaignId: 7, from, salt })
    );
  });
});

describe("hostile token (fail-safe behaviour)", () => {
  it("a token that claims success without moving funds makes settle revert", async () => {
    const t = await deploy("MockHostileToken", deployer);
    const e = await deploy("Eranos", deployer, await t.getAddress());
    const expiry = (await now(provider)) + DAY;
    await (await e.connect(creator).createCampaign(U(10), expiry, "")).wait();
    const w = newBacker();
    const p = { from: w.address, value: U(10), validAfter: 0n, validBefore: expiry + DAY, salt: ethers.ZeroHash, signature: "0x" + "11".repeat(65) };
    await expectRevert(e.connect(creator).settle(1, [p]), "UnexpectedTokenBehaviour");
  });

  it("re-entering settle from inside the token is blocked by the guard", async () => {
    const t = await deploy("MockHostileToken", deployer);
    await (await t.setMode(1)).wait();
    const e = await deploy("Eranos", deployer, await t.getAddress());
    const expiry = (await now(provider)) + DAY;
    await (await e.connect(creator).createCampaign(U(10), expiry, "")).wait();
    await (await t.setTarget(await e.getAddress(), 1)).wait();
    const w = newBacker();
    await (await t.mint(w.address, U(10))).wait();
    const p = { from: w.address, value: U(10), validAfter: 0n, validBefore: expiry + DAY, salt: ethers.ZeroHash, signature: "0x" + "11".repeat(65) };
    await (await e.connect(creator).settle(1, [p])).wait();
    expect(await t.reenterAttempted()).to.equal(true);
    expect(await t.reenterSucceeded()).to.equal(false);
    expect(await t.reenterSelector()).to.equal(e.interface.getError("Reentrancy").selector); // guard hit first
  });
});

describe("gas (local Shanghai EVM, mock token; the real token will differ)", () => {
  for (const n of [1, 10, 50, 100]) {
    it(`settle with ${n} pledge(s)`, async function () {
      this.timeout(120000);
      const c = await newCampaign({ goal: U(n) });
      const ps = [];
      for (let i = 0; i < n; i++) {
        const b = await funded(newBacker(), U(1));
        ps.push((await pledgeFor(b, c, U(1))).pledge);
      }
      const rc = await (await eranos.connect(creator).settle(c.id, ps)).wait();
      gasReport[`settle_${n}`] = rc.gasUsed;
      expect(await bal(await creator.getAddress())).to.equal(U(n));
    });
  }
});

// ---------------------------------------------------------------------------
// Randomised property test. Seeded JS model, NOT Foundry fuzzing.
// Property: either settle succeeds and exactly the model-accepted pledges moved (creator gains the
// sum, contract holds 0, each backer is debited exactly their accepted pledges), or it reverts
// GoalNotMet and no balance changed anywhere.
// ---------------------------------------------------------------------------
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("randomised property test (seeded model check)", () => {
  const SCENARIOS = 120;
  it(`holds across ${SCENARIOS} random scenarios`, async function () {
    this.timeout(600000);
    const rnd = mulberry32(0xe4a105);
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const stats = { funded: 0, reverted: 0, skipped: 0, accepted: 0 };

    for (let s = 0; s < SCENARIOS; s++) {
      const sid = await snapshot(provider);
      const n = 1 + Math.floor(rnd() * 12);
      const goal = U(1 + Math.floor(rnd() * 60));
      const c = await newCampaign({ goal });
      const t = await now(provider);

      const backers = [];
      const batch = [];
      const plan = [];
      const cancelled = new Set();

      for (let i = 0; i < n; i++) {
        let kind = pick(["ok", "ok", "ok", "ok", "badsig", "tampered", "expired", "future", "dup", "drained", "cancelled"]);
        if (kind === "dup" && batch.every((e) => !e.pledge)) kind = "ok"; // nothing to duplicate yet
        const amount = U(1 + Math.floor(rnd() * 25));
        const w = newBacker();
        backers.push(w);

        const dupCandidates = batch.map((e, k) => (e.pledge ? k : -1)).filter((k) => k >= 0);
        if (kind === "dup" && dupCandidates.length) {
          const src = pick(dupCandidates); // always duplicate a real (non-duplicate) entry
          batch.push({ ...batch[src].pledge });
          plan.push({ kind, dupOf: src });
          continue;
        }
        const holds = kind === "drained" ? amount - 1n : amount;
        await funded(w, holds);
        const signer = kind === "badsig" ? newBacker() : w;
        const signed = await signPledge({
          signer, domain, eranos: eranosAddr, campaignId: c.id, value: amount,
          validAfter: kind === "future" ? t + 5n * DAY : 0n,
          validBefore: kind === "expired" ? t - 5n : c.expiry + 3n * DAY,
        });
        let pledge = { ...signed.pledge, from: w.address }; // for badsig, claim to be w but signed by someone else
        if (kind === "tampered") pledge = { ...pledge, value: amount + 1n };
        batch.push({ pledge, nonce: signed.nonce, wallet: w });
        plan.push({ kind, amount, w, nonce: signed.nonce });
        if (kind === "cancelled") {
          const cancel = await signCancel({ signer: w, domain, nonce: signed.nonce });
          await (await token.connect(relayer).cancelAuthorization(cancel.authorizer, cancel.nonce, cancel.v, cancel.r, cancel.s)).wait();
          cancelled.add(i);
        }
      }

      // Model: in order, accept iff kind is valid, balance suffices, nonce unused.
      const used = new Set();
      const modelDebit = new Map();
      const modelBal = new Map(backers.map((w) => [w.address, 0n]));
      for (let i = 0; i < n; i++) {
        const p = plan[i];
        if (p.kind === "dup") continue; // placeholder, handled below
        modelBal.set(p.w.address, p.kind === "drained" ? p.amount - 1n : p.amount);
      }
      let expected = 0n;
      const accepted = [];
      for (let i = 0; i < batch.length; i++) {
        const p = plan[i];
        const entry = batch[i];
        const pl = entry.pledge ?? entry;
        const kind = p.kind === "dup" ? plan[p.dupOf].kind : p.kind; // a copy is as valid as its source
        const nonceOf = entry.nonce ?? batch[p.dupOf].nonce;
        let ok = kind === "ok" || kind === "drained"; // drained is signature-valid but fails the balance check below
        if (used.has(nonceOf)) ok = false;
        const who = pl.from;
        const have = modelBal.get(who) - (modelDebit.get(who) ?? 0n);
        if (ok && have < pl.value) ok = false;
        if (ok) {
          used.add(nonceOf);
          modelDebit.set(who, (modelDebit.get(who) ?? 0n) + pl.value);
          expected += pl.value;
          accepted.push(who);
          stats.accepted++;
        } else stats.skipped++;
      }

      const snapBal = new Map();
      for (const w of backers) snapBal.set(w.address, await bal(w.address));
      const creatorAddr = await creator.getAddress();
      const creatorBefore = await bal(creatorAddr);
      const calldata = batch.map((e) => e.pledge ?? e);

      if (expected >= goal) {
        await (await eranos.connect(creator).settle(c.id, calldata)).wait();
        stats.funded++;
        expect(await bal(creatorAddr) - creatorBefore, `scenario ${s}: creator gain`).to.equal(expected);
        expect(await bal(eranosAddr), `scenario ${s}: contract balance`).to.equal(0n);
        for (const w of backers) {
          expect(snapBal.get(w.address) - (await bal(w.address)), `scenario ${s}: backer debit`).to.equal(modelDebit.get(w.address) ?? 0n);
        }
      } else {
        await expectRevert(eranos.connect(creator).settle(c.id, calldata), "GoalNotMet");
        stats.reverted++;
        expect(await bal(creatorAddr), `scenario ${s}: creator unchanged`).to.equal(creatorBefore);
        expect(await bal(eranosAddr)).to.equal(0n);
        for (const w of backers) expect(await bal(w.address), `scenario ${s}: backer unchanged`).to.equal(snapBal.get(w.address));
      }
      await revert(provider, sid);
    }
    gasReport.property = stats;
    expect(stats.funded).to.be.greaterThan(10);
    expect(stats.reverted).to.be.greaterThan(10);
  });
});

after(() => {
  const out = Object.fromEntries(Object.entries(gasReport).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
  console.log("\nGAS/STATS REPORT (local, mock token):", JSON.stringify(out, null, 2));
});
