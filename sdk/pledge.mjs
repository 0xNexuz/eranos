// Eranos pledge SDK. Pure functions, no network. Used by tests, the settle script,
// the pledge board and the web UI, so the signing logic that ships is the logic that is tested.
import { ethers } from "ethers";

export const RECEIVE_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

export const CANCEL_TYPES = {
  CancelAuthorization: [
    { name: "authorizer", type: "address" },
    { name: "nonce", type: "bytes32" },
  ],
};

/** Token EIP-712 domain. For tUSD8 reported as name "tUSD8", version "2", chain 44005. Confirm with preflight. */
export function tokenDomain({ name = "tUSD8", version = "2", chainId, token }) {
  return { name, version, chainId, verifyingContract: token };
}

/** Must match Eranos.pledgeNonce exactly. */
export function pledgeNonce({ eranos, chainId, campaignId, from, salt }) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "address", "uint256", "uint256", "address", "bytes32"],
      ["ERANOS_PLEDGE_V1", eranos, chainId, campaignId, from, salt]
    )
  );
}

/** tUSD8 has 6 decimals. Parse human amounts to base units without float math. */
export const toUnits = (amount) => ethers.parseUnits(String(amount), 6);
export const fromUnits = (units) => ethers.formatUnits(units, 6);

/**
 * Sign a pledge with an ethers Signer (EOA). The recipient of the authorization is the Eranos
 * contract itself, so only Eranos can ever pull these funds.
 * Returns the Pledge struct the contract takes plus the nonce that was signed.
 */
export async function signPledge({ signer, domain, eranos, campaignId, value, validAfter = 0n, validBefore, salt }) {
  const from = await signer.getAddress();
  salt = salt ?? ethers.hexlify(ethers.randomBytes(32));
  const nonce = pledgeNonce({ eranos, chainId: domain.chainId, campaignId, from, salt });
  const message = { from, to: eranos, value, validAfter, validBefore, nonce };
  const signature = await signer.signTypedData(domain, RECEIVE_TYPES, message);
  return {
    pledge: { from, value, validAfter, validBefore, salt, signature },
    nonce,
    campaignId: BigInt(campaignId),
  };
}

/** Digest a smart wallet must approve (ERC-1271) for the same pledge. */
export function pledgeDigest({ domain, eranos, campaignId, from, value, validAfter = 0n, validBefore, salt }) {
  const nonce = pledgeNonce({ eranos, chainId: domain.chainId, campaignId, from, salt });
  return ethers.TypedDataEncoder.hash(domain, RECEIVE_TYPES, { from, to: eranos, value, validAfter, validBefore, nonce });
}

/** Backer-side withdrawal: sign a CancelAuthorization for a pledge nonce; anyone can submit it on the token. */
export async function signCancel({ signer, domain, nonce }) {
  const authorizer = await signer.getAddress();
  const sig = ethers.Signature.from(await signer.signTypedData(domain, CANCEL_TYPES, { authorizer, nonce }));
  return { authorizer, nonce, v: sig.v, r: sig.r, s: sig.s };
}

/** JSON-safe form (bigint -> string) for the pledge board and files. */
export const serializePledge = (p) => ({
  from: p.from,
  value: p.value.toString(),
  validAfter: p.validAfter.toString(),
  validBefore: p.validBefore.toString(),
  salt: p.salt,
  signature: p.signature,
});
export const deserializePledge = (p) => ({
  from: p.from,
  value: BigInt(p.value),
  validAfter: BigInt(p.validAfter),
  validBefore: BigInt(p.validBefore),
  salt: p.salt,
  signature: p.signature,
});
