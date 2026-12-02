// End-to-end rehearsal on the LOCAL test chain with the MOCK token: preflight, pledge board,
// demo script and settle script, using the same code paths the Aevum run will use.
// This is not evidence about Aevum or the real tUSD8.
import { expect } from "chai";
import { ethers } from "ethers";
import { startNode, stopNode, deploy, snapshot, revert, RPC } from "./harness.mjs";
import { createBoard, makeChain } from "../server/board.mjs";
import { preflight } from "../scripts/lib.mjs";
import { runDemo } from "../scripts/demo.mjs";
import { settleFromPledges } from "../scripts/settle.mjs";
import { tokenDomain, signPledge, serializePledge, toUnits } from "../sdk/pledge.mjs";

const U = toUnits;
let provider, deployer, creator, token, eranos, tokenAddr, eranosAddr, chainId, snap, board, boardUrl;

before(async function () {
  this.timeout(120000);
  provider = await startNode();
  [deployer, creator] = await Promise.all([0, 1].map((i) => provider.getSigner(i)));
  chainId = (await provider.getNetwork()).chainId;
  token = await deploy("MockTUSD8", deployer);
  tokenAddr = await token.getAddress();
  eranos = await deploy("Eranos", deployer, tokenAddr);
  eranosAddr = await eranos.getAddress();
  board = createBoard({ token: tokenAddr, eranos: eranosAddr, chainId: Number(chainId) });
  await new Promise((r) => board.server.listen(0, "127.0.0.1", r));
  boardUrl = `http://127.0.0.1:${board.server.address().port}`;
});
after(() => { board?.server.close(); stopNode(); });
beforeEach(async () => { snap = await snapshot(provider); });
afterEach(async () => { await revert(provider, snap); board.store.clear(); });

describe("preflight script logic", () => {
  it("passes against a token that has the EIP-3009 surface and a matching domain", async () => {
    const r = await preflight(provider, { token: tokenAddr, chainId: Number(chainId) });
    const failed = r.checks.filter((c) => c.status === "FAIL");
    expect(failed, JSON.stringify(failed)).to.have.length(0);
    expect(r.ok).to.equal(true);
    expect(r.unproven, "mock token surfaces revert data, so the probe should be conclusive").to.equal(false);
    expect(r.checks.find((c) => c.name === "receiveWithAuthorization call probe").status).to.equal("PASS");
    expect(r.gasLimit > 0n).to.equal(true);
  });
  it("fails for an address that is not an EIP-3009 token (it would block deployment)", async () => {
    const r = await preflight(provider, { token: eranosAddr, chainId: Number(chainId) });
    expect(r.ok).to.equal(false);
    // The selector scan alone is fooled (Eranos CALLS that function, so its bytecode contains the selector),
    // which is exactly why the call probe exists: it must not report PASS for a non-implementer.
    expect(r.checks.find((c) => c.name === "receiveWithAuthorization call probe").status).to.not.equal("PASS");
    expect(r.unproven).to.equal(true);
  });
  it("fails for an address with no code and for the wrong chain id", async () => {
    expect((await preflight(provider, { token: ethers.Wallet.createRandom().address, chainId: Number(chainId) })).ok).to.equal(false);
    expect((await preflight(provider, { token: tokenAddr, chainId: 44005 })).ok).to.equal(false);
  });
});

describe("pledge board", () => {
  const post = (body) => fetch(`${boardUrl}/pledges`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const domainOf = () => tokenDomain({ chainId, token: tokenAddr });
  const sign = async (campaignId, over = {}) => {
    const w = ethers.Wallet.createRandom();
    const { pledge } = await signPledge({ signer: w, domain: domainOf(), eranos: eranosAddr, campaignId, value: U(5), validBefore: BigInt(Math.floor(Date.now() / 1000)) + 86400n, ...over });
    return serializePledge(pledge);
  };

  it("accepts a valid pledge and reports totals as signed-not-settled", async () => {
    const r = await post({ campaignId: "1", pledge: await sign(1n) });
    expect(r.status).to.equal(201);
    const s = await (await fetch(`${boardUrl}/campaigns/1/summary`)).json();
    expect(s.pledges).to.equal(1);
    expect(s.totalSignedUnits).to.equal(U(5).toString());
    expect(s.note).to.contain("not yet on-chain");
  });
  it("rejects a pledge posted under the wrong campaign (nonce binding)", async () => {
    const r = await post({ campaignId: "2", pledge: await sign(1n) });
    expect(r.status).to.equal(400);
    expect((await r.json()).error).to.contain("signature does not match");
  });
  it("rejects tampered values, expired windows, bad signatures and malformed input", async () => {
    const good = await sign(1n);
    expect((await post({ campaignId: "1", pledge: { ...good, value: U(500).toString() } })).status).to.equal(400);
    expect((await post({ campaignId: "1", pledge: await sign(1n, { validBefore: 5n }) })).status).to.equal(400);
    expect((await post({ campaignId: "1", pledge: { ...good, signature: "0x1234" } })).status).to.equal(400);
    expect((await post({ campaignId: "abc", pledge: good })).status).to.equal(400);
    const bad = await fetch(`${boardUrl}/pledges`, { method: "POST", body: "not json" });
    expect(bad.status).to.equal(400);
    expect((await (await fetch(`${boardUrl}/campaigns/1/summary`)).json()).pledges).to.equal(0);
  });
  it("is idempotent for the same pledge", async () => {
    const p = await sign(1n);
    await post({ campaignId: "1", pledge: p });
    await post({ campaignId: "1", pledge: p });
    expect((await (await fetch(`${boardUrl}/campaigns/1/summary`)).json()).pledges).to.equal(1);
  });
});

describe("pledge board with chain checks (signing is free, so the board must not trust it)", () => {
  let guarded, url, expiry;
  const post = (campaignId, pledge) => fetch(`${url}/pledges`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ campaignId: String(campaignId), pledge: serializePledge(pledge) }) });
  const sign = async (w, campaignId, amount) => (await signPledge({ signer: w, domain: tokenDomain({ chainId, token: tokenAddr }), eranos: eranosAddr, campaignId, value: U(amount), validBefore: expiry + 86400n })).pledge;
  beforeEach(async () => {
    guarded = createBoard({ token: tokenAddr, eranos: eranosAddr, chainId: Number(chainId), chain: makeChain({ rpc: RPC, chainId: Number(chainId), token: tokenAddr, eranos: eranosAddr }) });
    await new Promise((r) => guarded.server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${guarded.server.address().port}`;
    expiry = BigInt((await provider.getBlock("latest")).timestamp) + 3600n;
    await (await eranos.connect(creator).createCampaign(U(10), expiry, "")).wait(); // campaign 1
  });
  afterEach(() => guarded.server.close());

  it("rejects pledges from empty wallets, so junk cannot inflate progress or crowd out real pledges", async function () {
    this.timeout(60000);
    for (let i = 0; i < 20; i++) expect((await post(1, await sign(ethers.Wallet.createRandom(), 1n, 1000))).status).to.equal(400);
    const real = ethers.Wallet.createRandom();
    await (await token.mint(real.address, U(10))).wait();
    expect((await post(1, await sign(real, 1n, 10))).status).to.equal(201);
    const sum = await (await fetch(`${url}/campaigns/1/summary`)).json();
    expect(sum.pledges).to.equal(1);
    expect(sum.totalSignedUnits).to.equal(U(10).toString());
    const list = (await (await fetch(`${url}/campaigns/1/pledges`)).json()).map((p) => ({ ...p, value: BigInt(p.value), validAfter: BigInt(p.validAfter), validBefore: BigInt(p.validBefore) }));
    const res = await settleFromPledges({ signer: creator, eranos: eranosAddr, campaignId: 1n, pledges: list, log: () => {} });
    expect(res.raised).to.equal(U(10));
  });

  it("rejects pledges for unknown, cancelled or funded campaigns", async () => {
    const w = ethers.Wallet.createRandom();
    await (await token.mint(w.address, U(50))).wait();
    const unknown = await post(99, await sign(w, 99n, 1));
    expect(unknown.status).to.equal(400);
    expect((await unknown.json()).error).to.contain("not open");
    await (await eranos.connect(creator).cancel(1n)).wait();
    expect((await post(1, await sign(w, 1n, 1))).status).to.equal(400);
  });

  it("rejects a backer pledging more in total than they hold, and more than 5 pledges", async () => {
    const w = ethers.Wallet.createRandom();
    await (await token.mint(w.address, U(6))).wait();
    expect((await post(1, await sign(w, 1n, 4))).status).to.equal(201);
    const over = await post(1, await sign(w, 1n, 4)); // 4 + 4 > 6
    expect(over.status).to.equal(400);
    expect((await over.json()).error).to.contain("less than their pledges");
    const again = await sign(w, 1n, 0.1);
    expect((await post(1, again)).status).to.equal(201);
    expect((await post(1, again)).status).to.equal(201); // same pledge twice is idempotent, not a second pledge
    for (let i = 0; i < 3; i++) expect((await post(1, await sign(w, 1n, 0.1))).status).to.equal(201);
    expect((await post(1, await sign(w, 1n, 0.1))).status).to.equal(429); // sixth
    expect((await (await fetch(`${url}/campaigns/1/summary`)).json()).pledges).to.equal(5);
  });

  it("does not record a pledge when the chain cannot be reached", async () => {
    const blind = createBoard({ token: tokenAddr, eranos: eranosAddr, chainId: Number(chainId), chain: { balanceOf: async () => { throw new Error("rpc down"); }, campaign: async () => { throw new Error("rpc down"); } } });
    const w = ethers.Wallet.createRandom();
    const r = await blind.handle("POST", "/pledges", { campaignId: "1", pledge: serializePledge(await sign(w, 1n, 1)) });
    expect(r.code).to.equal(503);
    expect((await blind.handle("GET", "/campaigns/1/pledges")).body.length).to.equal(0);
  });
});

describe("settlement picks pledges that can be collected (defence in depth for an unguarded list)", () => {
  it("settles the honest pledge even when 120 junk pledges and a withdrawn one are in the list", async function () {
    this.timeout(120000);
    const expiry = BigInt((await provider.getBlock("latest")).timestamp) + 3600n;
    await (await eranos.connect(creator).createCampaign(U(10), expiry, "")).wait();
    const domain = tokenDomain({ chainId, token: tokenAddr });
    const mk = async (w, amount) => (await signPledge({ signer: w, domain, eranos: eranosAddr, campaignId: 1n, value: U(amount), validBefore: expiry + 86400n }));
    const junk = [];
    for (let i = 0; i < 120; i++) junk.push((await mk(ethers.Wallet.createRandom(), 1000)).pledge);
    const real = ethers.Wallet.createRandom(), quitter = ethers.Wallet.createRandom();
    await (await token.mint(real.address, U(10))).wait();
    await (await token.mint(quitter.address, U(10))).wait();
    const gone = await mk(quitter, 10);
    const { signCancel } = await import("../sdk/pledge.mjs");
    const cx = await signCancel({ signer: quitter, domain, nonce: gone.nonce });
    await (await token.cancelAuthorization(cx.authorizer, cx.nonce, cx.v, cx.r, cx.s)).wait();
    const logs = [];
    const res = await settleFromPledges({ signer: creator, eranos: eranosAddr, campaignId: 1n, pledges: [...junk, gone.pledge, (await mk(real, 10)).pledge], log: (m) => logs.push(m) });
    expect(res.raised).to.equal(U(10));
    expect(res.accepted).to.equal(1n);
    expect(await token.balanceOf(quitter.address)).to.equal(U(10)); // the withdrawn pledge was not touched
    expect(logs.join("\n")).to.contain("120 not covered by the backer's balance, 1 used or withdrawn");
  });
});

describe("pledge board as a serverless function (api/board.mjs) with a fake Redis", () => {
  // Minimal stand-in for the Upstash REST API: POST [command, ...args] -> { result }.
  const fakeRedis = () => {
    const h = new Map();
    const fetchImpl = async (_url, init) => {
      const [c, key, f, v] = JSON.parse(init.body);
      if (!h.has(key)) h.set(key, new Map());
      const m = h.get(key);
      const result = c === "HSET" ? (m.set(f, v), 1) : c === "HVALS" ? [...m.values()] : c === "HLEN" ? m.size : null;
      return { ok: true, status: 200, json: async () => ({ result }) };
    };
    return { h, fetchImpl };
  };
  const call = async (handler, method, p, body) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(t) { this.text = t; } };
    await handler({ method, query: { p }, body }, res);
    return { code: res.statusCode, json: JSON.parse(res.text) };
  };
  let makeHandler;
  before(async () => {
    process.env.TOKEN = tokenAddr; process.env.ERANOS = eranosAddr; process.env.CHAIN_ID = String(chainId);
    ({ makeHandler } = await import("../api/board.mjs"));
  });
  const signed = async (campaignId) => {
    const w = ethers.Wallet.createRandom();
    const { pledge } = await signPledge({ signer: w, domain: tokenDomain({ chainId, token: tokenAddr }), eranos: eranosAddr, campaignId, value: U(5), validBefore: BigInt(Math.floor(Date.now() / 1000)) + 86400n });
    return serializePledge(pledge);
  };

  it("stores verified pledges in Redis and survives a cold start (a fresh handler reads them back)", async () => {
    const redis = fakeRedis();
    const env = { KV_REST_API_URL: "https://fake", KV_REST_API_TOKEN: "t" };
    const h1 = makeHandler({ env, fetchImpl: redis.fetchImpl, chain: null });
    expect((await call(h1, "POST", "pledges", { campaignId: "7", pledge: await signed(7n) })).code).to.equal(201);
    expect((await call(h1, "POST", "pledges", JSON.stringify({ campaignId: "7", pledge: await signed(7n) }))).code).to.equal(201); // string body
    const h2 = makeHandler({ env, fetchImpl: redis.fetchImpl, chain: null }); // new instance, same store
    const list = await call(h2, "GET", "campaigns/7/pledges");
    expect(list.json.length).to.equal(2);
    const sum = await call(h2, "GET", "campaigns/7/summary");
    expect(sum.json.totalSignedUnits).to.equal(U(10).toString());
    expect((await call(h2, "GET", "health")).json.storage).to.equal("redis");
  });

  it("rejects a pledge signed for another campaign, and unknown paths", async () => {
    const redis = fakeRedis();
    const h = makeHandler({ env: { KV_REST_API_URL: "https://fake", KV_REST_API_TOKEN: "t" }, fetchImpl: redis.fetchImpl, chain: null });
    const r = await call(h, "POST", "pledges", { campaignId: "8", pledge: await signed(7n) });
    expect(r.code).to.equal(400);
    expect(redis.h.size).to.equal(0);
    expect((await call(h, "GET", "nope")).code).to.equal(404);
  });

  it("refuses to accept pledges when no storage is configured, instead of losing them", async () => {
    const h = makeHandler({ env: {}, chain: null });
    expect((await call(h, "POST", "pledges", { campaignId: "7", pledge: await signed(7n) })).code).to.equal(503);
    const health = await call(h, "GET", "health");
    expect(health.json.ok).to.equal(false);
    expect(health.json.storage).to.equal("NOT CONFIGURED");
  });
});

describe("demo + settle scripts", () => {
  it("runs the whole flow through the board: backers hold zero gas, creator is paid exactly the goal", async function () {
    this.timeout(60000);
    await (await token.mint(await creator.getAddress(), U(100))).wait();
    const logs = [];
    const res = await runDemo({
      signer: creator, eranos: eranosAddr, token: tokenAddr, chainId: Number(chainId),
      backers: 4, pledgeEach: "2.5", boardUrl, log: (m) => logs.push(m),
    });
    // 4 x 2.5 = 10 tUSD8 seeded to backers then pulled back to the creator: net change is 0 for the creator,
    // so assert on the contract's own accounting and the backers' end state instead.
    expect(res.raised).to.equal(U(10));
    expect(res.accepted).to.equal(4n);
    for (const w of res.wallets) {
      expect(await provider.getBalance(w.address)).to.equal(0n); // never sent a tx, never held gas
      expect(await token.balanceOf(w.address)).to.equal(0n);
    }
    expect(await token.balanceOf(eranosAddr)).to.equal(0n);
    expect(logs.join("\n")).to.contain("nothing has moved on-chain yet");
  });

  it("evidence script rebuilds the funded campaign from chain logs (small chunks, like a capped RPC)", async function () {
    this.timeout(60000);
    const { collectEvidence, renderEvidence } = await import("../scripts/evidence.mjs");
    // Each test starts from a reverted chain, so create the on-chain history here.
    await (await token.mint(await creator.getAddress(), U(100))).wait();
    await runDemo({ signer: creator, eranos: eranosAddr, token: tokenAddr, chainId: Number(chainId), backers: 4, pledgeEach: "2.5", boardUrl, log: () => {} });
    const deployment = { address: eranosAddr, blockNumber: 0, chainId: Number(chainId), token: tokenAddr, txHash: ethers.ZeroHash, gasUsed: "0", solc: "x", evmVersion: "shanghai" };
    const ev = await collectEvidence({ provider, deployment, chunk: 3 });
    const funded = ev.campaigns.filter((k) => k.settleTx);
    expect(funded.length).to.equal(1);
    expect(funded[0].raised).to.equal(U(10));
    expect(funded[0].accepted).to.equal(4);
    expect(funded[0].settleStatus).to.equal(1);
    const { verifyExtras, receiptsIndex } = await import("../scripts/evidence.mjs");
    const extras = await verifyExtras({ provider, deployment, extras: [{ label: "real", hash: funded[0].settleTx }, { label: "typo", hash: ethers.ZeroHash.replace(/0$/, "1") }] });
    expect(extras[0].found && extras[0].ok).to.equal(true);
    expect(extras[1].found).to.equal(false); // a mistyped hash is reported, not listed as proof
    expect(receiptsIndex({ deployment, ...ev }).campaigns["1"].settle).to.equal(funded[0].settleTx);
    // A withdrawal by the campaign creator is found on the token without anyone supplying a hash.
    const { signCancel } = await import("../sdk/pledge.mjs");
    const cx = await signCancel({ signer: creator, domain: tokenDomain({ chainId, token: tokenAddr }), nonce: ethers.id("some pledge nonce") });
    const wtx = await (await token.cancelAuthorization(cx.authorizer, cx.nonce, cx.v, cx.r, cx.s)).wait();
    const ev2 = await collectEvidence({ provider, deployment: { ...deployment, deployer: await deployer.getAddress() }, chunk: 3 });
    expect(ev2.withdrawals.map((x) => x.tx)).to.deep.equal([wtx.hash]);
    expect(renderEvidence({ deployment, ...ev2 })).to.contain("## Pledge withdrawals");
    const md = renderEvidence({ deployment, ...ev, extras });
    expect(md).to.contain("NOT FOUND on this chain");
    expect(md).to.contain(funded[0].settleTx);
    expect(md).to.contain("Funded, 10.0 paid to creator");
  });

  it("refuses to send when pledges fall short, reports the shortfall, and moves nothing", async () => {
    const expiry = BigInt((await provider.getBlock("latest")).timestamp) + 3600n;
    await (await eranos.connect(creator).createCampaign(U(10), expiry, "")).wait();
    const w = ethers.Wallet.createRandom();
    await (await token.mint(w.address, U(4))).wait();
    const { pledge } = await signPledge({ signer: w, domain: tokenDomain({ chainId, token: tokenAddr }), eranos: eranosAddr, campaignId: 1n, value: U(4), validBefore: expiry + 86400n });
    let msg = "";
    try { await settleFromPledges({ signer: creator, eranos: eranosAddr, campaignId: 1n, pledges: [pledge], log: () => {} }); } catch (e) { msg = e.message; }
    expect(msg).to.contain("goal not met: 4.0 of 10.0 tUSD8");
    expect(msg).to.contain("Nothing was sent");
    expect(await token.balanceOf(w.address)).to.equal(U(4));
  });
});
