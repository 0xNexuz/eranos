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

export const MAX_BODY = 16 * 1024;
export const CORS = { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };

export function createBoard({ token, eranos, chainId, domainOverride, file, storage, storageName = "external", now = () => BigInt(Math.floor(Date.now() / 1000)) }) {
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

  // Storage is pluggable so the same request logic runs as a local server (memory + file) or as a
  // serverless function (hosted Redis). Shape: list(id) -> pledges[], count(id) -> n, put(id, nonce, pledge).
  const memory = {
    list: async (id) => [...(store.get(id)?.values() ?? [])],
    count: async (id) => store.get(id)?.size ?? 0,
    put: async (id, nonce, pledge) => {
      if (!store.has(id)) store.set(id, new Map());
      store.get(id).set(nonce, pledge);
      persist();
    },
  };
  const db = storage ?? memory;

  /** Transport-free request handler: returns { code, body }. Used by the HTTP server and by api/board.mjs. */
  async function handle(method, pathname, payload) {
    const m = /^\/campaigns\/(\d+)\/(pledges|summary)$/.exec(pathname);
    if (method === "GET" && pathname === "/health") return { code: 200, body: { ok: true, eranos, token, chainId: Number(domain.chainId), storage: storage ? storageName : "memory" } };
    if (method === "GET" && m) {
      const list = await db.list(m[1]);
      if (m[2] === "pledges") return { code: 200, body: list };
      const total = list.reduce((a, p) => a + BigInt(p.value), 0n);
      // Unsettled, off-chain pledges. Not proof of funds: balances are checked only at settlement.
      return { code: 200, body: { campaignId: m[1], pledges: list.length, totalSignedUnits: total.toString(), note: "signed pledges, not yet on-chain" } };
    }
    if (method === "POST" && pathname === "/pledges") {
      const j = payload;
      if (!j || typeof j !== "object") return { code: 400, body: { error: "invalid JSON" } };
      const v = verify(j.campaignId, j.pledge ?? {});
      if (!v.ok) return { code: 400, body: { error: v.error } };
      const key = String(j.campaignId);
      if ((await db.count(key)) >= 500) return { code: 429, body: { error: "campaign pledge limit reached" } };
      await db.put(key, v.nonce, serializePledge({ ...j.pledge, value: BigInt(j.pledge.value), validAfter: BigInt(j.pledge.validAfter), validBefore: BigInt(j.pledge.validBefore) }));
      return { code: 201, body: { ok: true, nonce: v.nonce } };
    }
    return { code: 404, body: { error: "not found" } };
  }

  const send = (res, code, body) => {
    res.writeHead(code, CORS);
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") return send(res, 204, {});
    const url = new URL(req.url, "http://x");
    const reply = (r) => send(res, r.code, r.body);
    const fail = (e) => send(res, 500, { error: `board error: ${e.message}` });
    if (req.method !== "POST") return handle(req.method, url.pathname).then(reply, fail);
    let body = "";
    req.on("data", (d) => { body += d; if (body.length > MAX_BODY) req.destroy(); });
    req.on("end", () => {
      let j = null;
      try { j = JSON.parse(body); } catch { /* handle() answers 400 */ }
      handle("POST", url.pathname, j).then(reply, fail);
    });
  });
  return { server, verify, store, handle };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  // HOST defaults to this machine only. A hosted board sets HOST=0.0.0.0 (it holds no keys and no funds).
  const { TOKEN, ERANOS, CHAIN_ID = "44005", PORT = "8787", HOST = "127.0.0.1", PLEDGE_FILE = "pledges.json" } = process.env;
  if (!TOKEN || !ERANOS) { console.error("Set TOKEN and ERANOS"); process.exit(2); }
  const { server } = createBoard({ token: TOKEN, eranos: ERANOS, chainId: Number(CHAIN_ID), file: PLEDGE_FILE });
  server.listen(Number(PORT), HOST, () => console.log(`pledge board on http://${HOST}:${PORT}`));
}
