// Choosing which signed pledges to settle. Pure logic: the caller supplies the on-chain reads.
// Why this exists: signing a pledge is free, so a list of pledges can contain ones that will be skipped
// at settlement (empty wallet, withdrawn, expired). Settling the first N blindly lets junk crowd out real
// pledges, so pick the ones that can actually be collected, largest first.
import { pledgeNonce } from "./pledge.mjs";

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

/**
 * @param pledges            deserialized pledges ({ from, value, validAfter, validBefore, salt, signature })
 * @param eranos, chainId, campaignId   identify the nonce each pledge was signed with
 * @param balanceOf          async (address) => bigint token balance
 * @param authorizationState async (address, nonce) => boolean, true when used or withdrawn (optional)
 * @param now                current time in seconds (bigint)
 * @param max                contract MAX_PLEDGES
 * @returns { batch, total, dropped: { expired, used, unfunded, overLimit } }
 */
export async function selectFundable({ pledges, eranos, chainId, campaignId, balanceOf, authorizationState, now, max = 100 }) {
  const dropped = { expired: 0, used: 0, unfunded: 0, overLimit: 0 };
  const live = pledges.filter((p) => {
    const ok = p.value > 0n && p.validAfter < now && p.validBefore > now;
    if (!ok) dropped.expired++;
    return ok;
  });
  const owners = [...new Set(live.map((p) => p.from.toLowerCase()))];
  const balances = new Map((await mapLimit(owners, 8, async (a) => [a, await balanceOf(a).catch(() => 0n)])));
  // Largest first, so the fewest pledges reach the goal and junk sorts behind real money.
  const sorted = [...live].sort((a, b) => (a.value < b.value ? 1 : a.value > b.value ? -1 : 0));
  const batch = [];
  let total = 0n;
  for (const p of sorted) {
    const who = p.from.toLowerCase(), left = balances.get(who) ?? 0n;
    if (left < p.value) { dropped.unfunded++; continue; }
    if (batch.length >= max) { dropped.overLimit++; continue; }
    if (authorizationState) {
      const nonce = pledgeNonce({ eranos, chainId, campaignId, from: p.from, salt: p.salt });
      // If the token cannot answer, keep the pledge: the contract skips it safely if it is unusable.
      if (await authorizationState(p.from, nonce).catch(() => false)) { dropped.used++; continue; }
    }
    balances.set(who, left - p.value);
    batch.push(p); total += p.value;
  }
  return { batch, total, dropped };
}
