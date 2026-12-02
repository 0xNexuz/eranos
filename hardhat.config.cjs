// Used ONLY to run a local in-memory EVM node for tests (`npx hardhat node`).
// Contracts are compiled by scripts/compile.mjs (solc-js), not by Hardhat,
// so `sources` points at an empty directory to stop Hardhat fetching a compiler.
// hardfork "shanghai" means Cancun opcodes (MCOPY, TSTORE, blob ops) fail locally,
// matching what other entrants report about Aevum.
module.exports = {
  paths: { sources: "./hh-empty" },
  solidity: "0.8.23",
  networks: {
    hardhat: {
      hardfork: "shanghai",
      chainId: 31337,
      accounts: { count: 30 },
      allowUnlimitedContractSize: false,
    },
  },
};
