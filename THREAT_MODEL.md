# Eranos threat model

Scope: `src/Eranos.sol`, the pledge signing scheme in `sdk/pledge.mjs`, and the pledge board. Assets at risk: backers' tUSD8 and the creator's expected proceeds.
Status: testnet only, unaudited. Every "Test" below is a local test against a **mock** token unless stated.

## Actors

| Actor | Can | Cannot |
|---|---|---|
| Backer | sign pledges, withdraw them, empty their own balance | move other people's funds |
| Creator | create/cancel a campaign, settle before the deadline | pull funds without valid pledges, change a pledge amount or destination |
| Settler (anyone, after the deadline) | submit signed pledges | redirect proceeds (always paid to the creator) |
| Pledge board | withhold or delay pledges | move money, forge or alter a pledge |
| Attacker with a copied pledge | submit it | pay anyone but Eranos, use it for another campaign, use it twice |

## Attacks and what stops them

| Attack | Mitigation | Test |
|---|---|---|
| Replay a pledge into a different campaign (all campaigns share one payee) | nonce = hash(contract, chain, **campaign id**, backer, salt); the backer signs that nonce | `a pledge for campaign A cannot be redirected into campaign B` |
| Settle a funded campaign again | status check, token nonce already used | `a funded campaign cannot be settled twice` |
| Duplicate a pledge in one batch | token marks the nonce used | `the same authorization twice in one batch is only counted once` |
| Tamper with amount or claim another backer's address | signature covers all fields | `a tampered amount…`, `a signature from someone else is skipped` |
| Pull a pledge directly on the token | `receiveWithAuthorization` is payee-only; a transfer call needs a different typehash | `a third party cannot pull a pledge directly on the token` |
| Front-run `settle` with a minimal subset | before the deadline only the creator may settle | `before expiry only the creator may settle` |
| Settler steals proceeds | proceeds go to `campaign.creator` | `after expiry anyone may settle, and proceeds still go to the creator` |
| Backer drains balance to make settlement fail | per-pledge `try/catch`; goal checked on what actually moved; whole tx reverts if short | `a backer who drained their balance…`, property test |
| Partial pull then failure leaves stranded funds | single transaction: either all pulled and forwarded, or revert | `reverts GoalNotMet and moves nothing…`, property test |
| Reentrancy from a hostile token | `nonReentrant` on `settle` | `re-entering settle from inside the token is blocked by the guard` |
| Token reports success but moves nothing / charges a fee | balance-delta check, revert `UnexpectedTokenBehaviour` | `a token that claims success without moving funds…` |
| Expired or not-yet-valid authorizations | enforced by the token window; skipped | `authorizations outside their time window are skipped` |
| Backer wants out before settlement | `cancelAuthorization` on the token | `a backer can withdraw a pledge…` |
| Cancelled campaign settles anyway | status check | `only the creator can cancel; cancelled campaigns cannot settle` |
| Cancun-only opcodes break on Aevum | compiled for Shanghai; test scans runtime bytecode | `compiles to Shanghai bytecode…` |
| Board accepts forged pledges | board verifies EIP-712 signature, campaign binding and window | board tests in `test/e2e.test.mjs` |
| Free pledge spam: empty wallets sign pledges to fake progress, crowd real pledges out of the 100-pledge batch, or fill the board | board refuses pledges the backer's balance does not cover, pledges to campaigns that are not open, and more than 5 per backer; settlement independently selects funded, unused pledges, largest first | `rejects pledges from empty wallets…`, `settles the honest pledge even when 120 junk pledges…` |
| Board records pledges unchecked when the chain is unreachable | fails closed with HTTP 503 | `does not record a pledge when the chain cannot be reached` |
| Signing page serves altered library code from a CDN | ethers is shipped with the site as a pinned file | code review (`web/index.html` import map) |

Each safety check was removed one at a time and the suite failed every time (`npm run mutation`, 6 of 6 caught).

## What these claims do not cover

* **The real tUSD8.** Everything assumes standard EIP-3009 behaviour. If the live token differs (missing `receiveWithAuthorization`, different domain version, fees, hooks), results change. `npm run preflight` checks what it can; one real settle is the final proof.
* **Aevum itself.** Gas limits, RPC behaviour (reported to hide revert data and cap `eth_getLogs`), reorgs, and operator keys are out of scope. Only the pledge signature scheme is under our control.
* **Creator trust.** On success the creator receives everything at once. There are no milestones, disputes or clawbacks.
* **Board spam by funded wallets.** A wallet that really holds tUSD8 can still pledge and then move the money. That pledge is skipped at settlement; it cannot be prevented without deposits.
* **Fonts.** The page loads one typeface from Google Fonts. It is styling only and cannot touch signing, but it is a third-party request.
* **Availability.** If no one holds the pledge signatures, no one can settle. The board is a convenience; signatures should also be exported.
* **Front-end.** `web/index.html` has been used once end to end with MetaMask on the hosted site, and its logic is covered by a jsdom flow test with a stand-in wallet. It has not been tested across wallets, browsers or phones. It renders on-chain and board data with `textContent` only (no `innerHTML`); that is a code-review claim, not a test.
* **Gas at scale.** Settlement is one transaction capped at 100 pledges; the real cost is unmeasured.
* **Audit.** None. A random-scenario test is a seeded JavaScript model, not formal verification or Foundry fuzzing.
