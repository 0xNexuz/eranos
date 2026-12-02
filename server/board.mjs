// Pledge board: a tiny HTTP service that collects SIGNED pledges (never funds, never keys).
// It verifies each pledge's signature, campaign binding and time window before storing it.
// Trust: the board can withhold pledges (liveness) but cannot move or redirect funds; the
// signatures are bound to the Eranos contract and one campaign. Anyone holding the signatures
// can settle, so the board is a convenience, not a custodian. Export /campaigns/:id/pledges to files.
//
//   TOKEN=0x... ERANOS=0x... CHAIN_ID=44005 node server/board.mjs
import http from "node:http";
import fs from "node:fs";
import { ethers } from "ethers";
import { RECEIVE_TYPES, tokenDomain, pledgeNonce, serializePledge } from "../sdk/pledge.mjs";

const MAX_BODY = 16 * 1024;

export function createBoard({ token, eranos, chainId, domainOverride, file, now = () => BigInt(Math.floor(Date.now() / 1000)) }) {
  const domain = domainOverride ?? tokenDomain({ chainId, token });
  const store = new Map(); // campaignId -> Map(nonce -> serialized pledge)
  if (file && fs.existsSync(file)) {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")))) store.set(k, new Map(Object.entries(v)));
  }
  const persist = () => file && fs.writeFileSync(file, JSON.stringify(Object.fromEntries([...store].map(([k, m]) => [k, Object.fromEntries(m)]))));

  /** Returns { ok, error? , nonce? }. EOA (65-byte) signatures only: smart-wallet pledges are verified on-chain at settle. */
  function verify(campaignId, p) {
    try {
      if (!/^\d+$/.test(String(campaignId))) return { ok: false, error: "campaignId must be an integer" };
      if (!ethers.isAddress(p.from)) return { ok: false, error: "bad from address" };
      const value = BigInt(p.value), validAfter = BigInt(p.validAfter), validBefore = BigInt(p.validBefore);
      if (value <= 0n) return { ok: false, error: "value must be positive" };
      if (validBefore <= now()) return { ok: false, error: "authorization already expired" };
      if (!/^0x[0-9a-fA-F]{64}$/.test(p.salt)) return { ok: false, error: "salt must be 32 bytes hex" };
      if (!/^0x[0-9a-fA-F]{130}$/.test(p.signature)) return { ok: false, error: "only 65-byte EOA signatures are accepted by the board" };
      const nonce = pledgeNonce({ eranos, chainId: domain.chainId, campaignId: BigInt(campaignId), from: p.from, salt: p.salt });
      const signer = ethers.verifyTypedData(domain, RECEIVE_TYPES, { from: p.from, to: eranos, value, validAfter, validBefore, nonce }, p.signature);
      if (signer.toLowerCase() !== p.from.toLowerCase()) return { ok: false, error: "signature does not match `from` (wrong campaign, contract, amount or chain?)" };
      return { ok: true, nonce };
    } catch (e) {
      return { ok: false, error: `invalid pledge: ${e.shortMessage ?? e.message}` };
    }
  }

  const send = (res, code, body) => {
    res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") return send(res, 204, {});
    const url = new URL(req.url, "http://x");
    const m = /^\/campaigns\/(\d+)\/(pledges|summary)$/.exec(url.pathname);
    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, eranos, token, chainId: Number(domain.chainId) });
    if (req.method === "GET" && m) {
      const list = [...(store.get(m[1])?.values() ?? [])];
      if (m[2] === "pledges") return send(res, 200, list);
      const total = list.reduce((a, p) => a + BigInt(p.value), 0n);
      // Unsettled, off-chain pledges. Not proof of funds: balances are checked only at settlement.
      return send(res, 200, { campaignId: m[1], pledges: list.length, totalSignedUnits: total.toString(), note: "signed pledges, not yet on-chain" });
    }
    if (req.method === "POST" && url.pathname === "/pledges") {
      let body = "";
      req.on("data", (d) => { body += d; if (body.length > MAX_BODY) req.destroy(); });
      req.on("end", () => {
        let j;
        try { j = JSON.parse(body); } catch { return send(res, 400, { error: "invalid JSON" }); }
        const v = verify(j.campaignId, j.pledge ?? {});
        if (!v.ok) return send(res, 400, { error: v.error });
        const key = String(j.campaignId);
        if (!store.has(key)) store.set(key, new Map());
        if (store.get(key).size >= 500) return send(res, 429, { error: "campaign pledge limit reached" });
        store.get(key).set(v.nonce, serializePledge({ ...j.pledge, value: BigInt(j.pledge.value), validAfter: BigInt(j.pledge.validAfter), validBefore: BigInt(j.pledge.validBefore) }));
        persist();
        send(res, 201, { ok: true, nonce: v.nonce });
      });
      return;
    }
    send(res, 404, { error: "not found" });
  });
  return { server, verify, store };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  // HOST defaults to this machine only. A hosted board sets HOST=0.0.0.0 (it holds no keys and no funds).
  const { TOKEN, ERANOS, CHAIN_ID = "44005", PORT = "8787", HOST = "127.0.0.1", PLEDGE_FILE = "pledges.json" } = process.env;
  if (!TOKEN || !ERANOS) { console.error("Set TOKEN and ERANOS"); process.exit(2); }
  const { server } = createBoard({ token: TOKEN, eranos: ERANOS, chainId: Number(CHAIN_ID), file: PLEDGE_FILE });
  server.listen(Number(PORT), HOST, () => console.log(`pledge board on http://${HOST}:${PORT}`));
}
