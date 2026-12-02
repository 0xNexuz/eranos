<p align="center"><img src="web/favicon.svg" width="96" alt="Eranos: a pot with a flame, in pixel art"></p>

<h1 align="center">Eranos</h1>

<p align="center"><b>Pledge now. Pay only if the goal is met.</b><br>
All-or-nothing crowdfunding on QDay Aevum, settled in tUSD8 with signed pledges.</p>

<p align="center">
<a href="https://eranos-snowy.vercel.app/">Live demo</a> ·
<a href="https://youtu.be/laQtMCc-j2Y">Demo video (2 min)</a> ·
<a href="docs/EVIDENCE.md">On-chain evidence</a> ·
<a href="THREAT_MODEL.md">Threat model</a> ·
<a href="https://explorer-test.qday.info/address/0xA23288e855A70925C27De5616548BFe05f50FACa">Contract on the explorer</a>
</p>

<p align="center"><a href="https://eranos-snowy.vercel.app/"><img src="docs/img/home.png" alt="The Eranos home page: the headline 'Pledge now, pay only if the goal is met' beside a pixel-art pot on a grid" width="100%"></a></p>

Entry for Aevum Builder Challenge #1, **Crowdfunding** track, by [0xNexuz](https://github.com/0xNexuz).
*Eranos (ἔρανος) is the ancient Greek word for a communal fund that members each contribute to.*

> **Status:** deployed on Aevum testnet (chain 44005) at
> [`0xA23288e855A70925C27De5616548BFe05f50FACa`](https://explorer-test.qday.info/address/0xA23288e855A70925C27De5616548BFe05f50FACa)
> and settled against the real tUSD8. Every transaction link is in [docs/EVIDENCE.md](docs/EVIDENCE.md), which is generated from the chain.
> Testnet only. Unaudited.

**Demo video:** https://youtu.be/laQtMCc-j2Y (2 minutes 18 seconds). It is built from screen recordings of the live site: a campaign that reaches its goal and settles in one transaction, then a second one where the backer withdraws, a settle attempt is refused and the creator cancels. In those recordings one wallet plays both creator and backer.

The live demo needs a browser wallet on QDay Aevum Testnet to pledge. Campaigns can be browsed without one.

## The problem

Crowdfunding either takes your money up front and runs a refund process if the goal fails, or collects promises that are not binding.
Both put the risk on backers: locked funds, a creator who can vanish, or an escrow contract that has to get refunds right.

## How it works

```mermaid
sequenceDiagram
    autonumber
    actor B as Backer
    participant P as Pledge board
    actor C as Creator
    participant E as Eranos contract
    participant T as tUSD8 token
    B->>P: Signed pledge (no gas, no transfer)
    Note over B,P: The signature can only pay Eranos, and only for this campaign
    P-->>P: Check signature, campaign is open, balance covers it
    C->>P: Fetch the pledges
    C->>E: settle(campaign, pledges)
    loop each pledge
        E->>T: receiveWithAuthorization
        T-->>E: tUSD8 from the backer, or skipped if invalid
    end
    alt pledges reach the goal
        E->>C: Pay the total in the same transaction
    else short of the goal
        E--xC: Revert. Nothing has moved.
    end
```

* A backer signs once, off-chain. **No deposit, no gas.** Signing moves nothing.
* `settle` pulls every valid pledge and pays the creator in **one transaction, or reverts**. There is no escrow balance and no refund path to get wrong.
* Each pledge can only pay the Eranos contract (`receiveWithAuthorization` is payee-only), and its nonce is bound to one campaign, so it cannot be redirected to another campaign or to the settler.
* Before the deadline only the creator may settle (so nobody can front-run with a minimal subset). After it, anyone may, for 3 days. Proceeds always go to the creator.
* A backer can withdraw before settlement by signing `CancelAuthorization` on the token.
* Smart-wallet pledges (ERC-1271, for example a post-quantum account) use the token's `bytes signature` overload.

## The interface

<p align="center"><img src="docs/img/artwork-states.png" alt="Three states of the artwork: the pot asleep, a flame partly risen with two backers, and a full flame with four backers" width="100%"></p>

The scene beside the page is a gauge, not decoration. It reads the open campaign: the flame's height is the share of the goal that has been signed, one figure stands beside the pot for each pledge (up to four), and the flame only reaches the top once the campaign has settled on-chain. The three pictures above were rendered from the page with the state set by hand; on the site the same drawing is driven by campaign data.

Any wallet installed in the browser can connect; with more than one, the page asks which to use.

## Why it needs Aevum's stablecoin

The whole design leans on tUSD8's EIP-3009 support: per-pledge random nonces, `validAfter/validBefore` windows, payee-bound `receive`, and `cancelAuthorization`. Without it this would be a normal escrow. `npm run preflight` checks this against the live chain before any deploy. Result on 2 Dec 2026: tUSD8 is a FiatTokenV2-style token behind a proxy (implementation `0xD6bE708F41b07b2F4A7B48889b8e16626e317597`); a deliberately wrong `receiveWithAuthorization` call is rejected with "FiatTokenV2: caller must be the payee"; both signature overloads, `cancelAuthorization` and `authorizationState` are present; the EIP-712 domain is `tUSD8` / version `2`.

## Evidence: what is real and what is not

| Claim | Status | Evidence |
|---|---|---|
| Contract logic is correct under the attacks listed in the threat model | **Real, local** | 31 unit/property tests + 18 end-to-end tests, all passing, on an in-memory EVM with the Shanghai hardfork |
| Tests can actually fail | **Real, local** | `npm run mutation`: 6 deliberate safety breaks, all 6 caught |
| Token used in the local tests | **MOCK** | `src/mocks/MockTUSD8.sol` reproduces EIP-3009 semantics. It is not the real tUSD8 |
| Real tUSD8 supports what Eranos needs | **Real, Aevum testnet** | `npm run preflight` passes (read-only; anyone can re-run it) |
| Deployed on Aevum testnet | **Real, Aevum testnet** | Deploy tx [`0xc7f1d2dd…fe10da`](https://explorer-test.qday.info/tx/0xc7f1d2ddcd5bdcd980c2be82d7329fc4f0cfd63647536bd8640347d8c0fe10da), block 4666823, 1,208,342 gas |
| Pledges settle with the real tUSD8 | **Real, Aevum testnet** | Funded campaigns with settle tx links and gas in [docs/EVIDENCE.md](docs/EVIDENCE.md) (`npm run evidence` regenerates it from chain logs). Backers in those runs held zero gas |
| Failure and exit paths on Aevum | **Real, Aevum testnet** | Campaign 4: a settle that fell short was refused before any transaction was sent, the backer withdrew the pledge on the real tUSD8 (`cancelAuthorization`), and the creator cancelled the campaign. Withdrawal and cancel transactions are in [docs/EVIDENCE.md](docs/EVIDENCE.md) |
| Behaviour not exercised on Aevum | **Local only** | Replay and tamper attempts, smart-wallet (ERC-1271) pledges, settlement by a third party after the deadline, and the hostile-token cases are proven in the local tests, not on the live chain |
| Aevum block gas limit | **Real** | 30,000,000 (read by preflight) |
| Web UI works in a wallet | **Real, Aevum testnet** | Campaigns 3 and 4 were run through the hosted page with a browser wallet on 2 Dec 2026 (see EVIDENCE.md). The page logic is also covered by `npm run test:ui` (jsdom, local chain, stand-in wallets) |
| Pledge board, demo and settle scripts | **Real, local** | Exercised by the end-to-end tests against the local chain |
| Randomised testing | **Seeded JS model**, not Foundry fuzzing | 120 scenarios: 68 funded, 52 reverted, 324 pledges accepted, 479 skipped |

## Quickstart

```bash
npm install
npm run test:all          # 31 unit + 18 end-to-end tests + the UI flow, local, no network needed
npm run mutation          # prove the tests catch broken safety checks

# Against the real chain (testnet key only, never a real key):
npm run preflight                                   # read-only; must pass before deploying
PRIVATE_KEY=0x... npm run deploy                    # refuses to run if preflight fails
TOKEN=0x... ERANOS=0x... npm run board              # pledge board on :8787
PRIVATE_KEY=0x... ERANOS=0x... BOARD_URL=http://127.0.0.1:8787 npm run demo
npm run evidence                                    # rebuild docs/EVIDENCE.md and web/receipts.json from chain logs
npm run web                                         # then open http://localhost:8080/web/
```

Compiled with solc-js 0.8.23 for the Shanghai EVM (Aevum has no Cancun opcodes, per other entrants; a test asserts the bytecode contains none).
Foundry/Hardhat compilation was **not run**; the code is plain Solidity 0.8.23.

## Gas

On Aevum with the real tUSD8, see the settle() gas column in [docs/EVIDENCE.md](docs/EVIDENCE.md). Local figures with the mock token, for scale:

| settle() pledges | gas |
|---|---|
| 1 | ~131k |
| 10 | ~530k |
| 50 | ~2.30M |
| 100 (`MAX_PLEDGES`) | ~4.52M |

Aevum's block gas limit is 30M. A 100-pledge settle has only been measured locally with the mock token.

## Pledge board API

The board stores signed pledges and nothing else: no keys, no funds. Hosted at `https://eranos-snowy.vercel.app/board`; locally `npm run board` serves the same routes at the root.

| Route | Does |
|---|---|
| `GET /health` | Contract, token, chain, storage in use, and whether chain checks are on |
| `POST /pledges` with `{ campaignId, pledge }` | Verifies and records one pledge. `pledge` is `{ from, value, validAfter, validBefore, salt, signature }` with numbers as decimal strings |
| `GET /campaigns/:id/pledges` | Every recorded pledge for the campaign (anyone can settle from this list) |
| `GET /campaigns/:id/summary` | Count and total of recorded pledges. These are promises, not deposits |

A pledge is recorded only if all of these hold: the signature matches `from`, this contract, this campaign and this chain; the campaign is open on-chain; the backer's token balance covers all their pledges to that campaign; the backer has fewer than 5 pledges there. If the chain cannot be read the pledge is refused (HTTP 503) rather than recorded unchecked.

**Why the balance check exists:** signing is free, so an unchecked board can be filled with pledges from empty wallets. That would show false progress and crowd real pledges out of a 100-pledge settlement. The board refuses them, and settlement (`sdk/select.mjs`, used by the page and by `npm run settle`) independently picks only pledges that are funded, unused and in their time window, largest first. Both are covered by tests.

## Roadmap

1. Milestone release: pay the creator in tranches that backers can stop, instead of all at once.
2. Settlement in several transactions, to lift the 100-pledge cap.
3. Smart-account backers on Aevum (the contract already accepts ERC-1271 signatures; shown locally, not yet on the live chain).
4. A board anyone can mirror, so no single host can withhold pledges.
5. An independent audit before any mainnet deployment.

## Limitations

* **One-transaction settlement**, capped at 100 pledges per campaign.
* **Pledges are promises.** A backer can empty their balance before settlement; that pledge is skipped and the goal may then fail.
* **A balance check is a snapshot.** A backer can still move their tUSD8 after pledging. The board check stops free spam; it does not make a pledge a deposit.
* **Hosted board:** on Vercel the board runs as a serverless function (`api/board.mjs`) and keeps pledges in a hosted Redis store. It holds no keys or funds; if the store is not connected it refuses pledges (HTTP 503) rather than lose them.
* **The pledge board is a liveness dependency, not a custody risk.** It can withhold pledges; it cannot move money. Anyone holding the signatures can settle.
* **No milestone release.** The creator receives everything at once on success. That is the MVP trade-off.
* After the deadline anyone may settle with a subset of pledges that still reaches the goal, so the creator should settle before the deadline to collect all of them.
* **Unaudited, testnet only.** See [THREAT_MODEL.md](THREAT_MODEL.md) for what the claims do not cover.

## Rules compliance

* All code in this repository was written between 30 Nov and 2 Dec 2026, inside the build period (16 Nov to 11 Dec). Nothing is carried over from an earlier project.
* Settlement targets Aevum testnet (chain 44005) and tUSD8 only; the local chain is used for tests.
* MIT licence. Dependencies are listed in [NOTICE](NOTICE).

## Layout

<details>
<summary>Where things are in the repository</summary>

```
src/Eranos.sol            the contract
src/mocks/                MOCKS ONLY: token, ERC-1271 wallet, hostile token
sdk/pledge.mjs            signing + nonce logic shared by tests, board, scripts and UI
server/board.mjs          pledge board (verifies and stores signed pledges)
api/board.mjs             the same board as a Vercel serverless function (Redis storage)
sdk/select.mjs            picks the pledges that can actually be collected before settling
web/vendor/               pinned copy of ethers 6.17.0, so the signing page loads no code from a CDN
scripts/                  compile, preflight, deploy, demo, settle, evidence, mutation-check
test/                     unit + property tests, end-to-end rehearsal, UI flow
web/index.html            single-file UI
docs/EVIDENCE.md          on-chain evidence, generated by `npm run evidence`
docs/img/                 pictures used in this README
```

</details>
