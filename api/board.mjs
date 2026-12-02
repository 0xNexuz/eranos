// Pledge board as a Vercel serverless function. Same verification and request logic as server/board.mjs;
// only the storage differs (hosted Redis over its REST API, because a function keeps nothing between calls).
// It holds no keys and no funds. Reached through the /board/... rewrites in vercel.json.
//
// Environment (set in the Vercel project):
//   ERANOS, TOKEN                      contract addresses (default to the Aevum testnet deployment below)
//   KV_REST_API_URL, KV_REST_API_TOKEN  added automatically when an Upstash Redis store is connected
//   (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are accepted too)
import { createBoard, makeChain, CORS, MAX_BODY } from "../server/board.mjs";

const TOKEN = process.env.TOKEN ?? "0x456569838f1d43009A91ebA4263147Afd7233483";
const ERANOS = process.env.ERANOS ?? "0xA23288e855A70925C27De5616548BFe05f50FACa";
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 44005);
const RPC = process.env.RPC ?? "https://rpc-test.qday.info";

export function redisStorage({ url, token, fetchImpl = fetch, prefix = `eranos:${CHAIN_ID}:${ERANOS.toLowerCase()}` }) {
  const cmd = async (...args) => {
    const r = await fetchImpl(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(args) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(`storage ${r.status}${j.error ? ": " + j.error : ""}`);
    return j.result;
  };
  const key = (id) => `${prefix}:campaign:${id}`;
  return {
    list: async (id) => ((await cmd("HVALS", key(id))) ?? []).map((v) => JSON.parse(v)),
    count: async (id) => Number((await cmd("HLEN", key(id))) ?? 0),
    put: async (id, nonce, pledge) => { await cmd("HSET", key(id), nonce, JSON.stringify(pledge)); },
  };
}

export function makeHandler({ env = process.env, fetchImpl = fetch, chain = makeChain({ rpc: RPC, chainId: CHAIN_ID, token: TOKEN, eranos: ERANOS }) } = {}) {
  const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN;
  const configured = Boolean(url && token);
  const board = createBoard({
    token: TOKEN, eranos: ERANOS, chainId: CHAIN_ID, chain,
    storage: configured ? redisStorage({ url, token, fetchImpl }) : undefined, storageName: "redis",
  });
  return async function handler(req, res) {
    for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
    const end = (code, body) => { res.statusCode = code; res.end(JSON.stringify(body)); };
    if (req.method === "OPTIONS") return end(204, {});
    const p = req.query?.p;
    const pathname = "/" + (Array.isArray(p) ? p.join("/") : String(p ?? "")).replace(/^\/+/, "");
    // Without durable storage a serverless board would silently lose pledges, so refuse instead of pretending.
    if (!configured && pathname !== "/health") return end(503, { error: "pledge storage is not configured on the server (connect a Redis store to the Vercel project)" });
    let payload = req.body;
    if (typeof payload === "string") {
      if (payload.length > MAX_BODY) return end(413, { error: "body too large" });
      try { payload = JSON.parse(payload); } catch { payload = null; }
    } else if (payload && JSON.stringify(payload).length > MAX_BODY) return end(413, { error: "body too large" });
    try {
      const r = await board.handle(req.method, pathname, payload);
      if (pathname === "/health" && !configured) r.body = { ...r.body, storage: "NOT CONFIGURED", ok: false };
      end(r.code, r.body);
    } catch (e) {
      end(500, { error: `board error: ${e.message}` });
    }
  };
}

export default makeHandler();
