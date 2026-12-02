# Next steps (what only you can do, in order)

Submissions close **11 Dec 2026, 08:00 UTC (09:00 Lagos)**. The top 5 present live on **15 Dec, 06:00 UTC (07:00 Lagos)**; a pre-recorded demo is not accepted for them.

## 0. Settle three open questions first
1. **Registered on DoraHacks?** Registration and submission both happen there.
2. **AI-usage rules and the "bonus track"** are not on the public page. They may be in the starter kit (Google Drive link on qday.io/builder-challenge) or on Discord. Read them before you submit.
3. **Whose entry is this?** Your personal 0xNexuz entry or a FutureUNI entry. It affects the README credit line, repo owner, and whether FutureUNI brand styling applies to `web/index.html`.

## 1. Run the local suite on your machine
```bash
npm install
npm run test:all     # expect 31 + 10 passing
npm run mutation     # expect "All mutations were caught"
```

## 2. Run the read-only preflight against the real chain (the two checks I could not run)
```bash
npm run preflight
```
It must PASS. Look at these lines specifically:
* `receiveWithAuthorization call probe`: PASS means the function exists. WARN/INCONCLUSIVE means the RPC hides revert data; then treat support as unproven until step 4 succeeds.
* `EIP-712 domain separator matches`: confirms the signing domain (`tUSD8`, version `2`, chain 44005) rather than assuming it.
* `present: ...` lines show whether EntryPoint, Multicall3, a CREATE2 deployer and the ERC-8004 registries exist on Aevum.
* The block gas limit it prints tells you if `MAX_PLEDGES = 100` is realistic.

**If `receiveWithAuthorization` is missing:** do not deploy as is. The fallback is EIP-2612 `permit` + `transferFrom` (the token is reported to have `permit`), which needs a contract change and re-testing. Tell me and I will do it.

## 3. Deploy and prove it
1. Get tQDAY and tUSD8 from https://faucet.qday.info (throwaway testnet key only).
2. `PRIVATE_KEY=0x... npm run deploy` (it refuses to run if preflight fails).
3. `TOKEN=0x... ERANOS=<address> npm run board`
4. `PRIVATE_KEY=0x... ERANOS=<address> BOARD_URL=http://127.0.0.1:8787 BACKERS=1 npm run demo` first (the smallest real proof), then `BACKERS=3`.
5. Paste the deploy tx, a `settle` tx and the explorer links into the README "Evidence" table, and change the status banner at the top of the README.

## 4. Before you submit
* Open `web/index.html` (`npm run web`, then http://localhost:8080/web/) with MetaMask and walk the full flow once. It has never been run in a browser.
* Record the demo video (required) and rehearse the 3 to 5 minute live version.
* Public GitHub repo, MIT licence, README, architecture and workflow docs: all present in this folder.
* Commit under your own identity. Nothing in this folder adds a co-author or AI attribution line.
