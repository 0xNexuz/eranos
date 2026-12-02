// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

// MOCK. TEST ONLY. A minimal ERC-1271 wallet whose "signature" is just a
// pre-approved digest marker, used to prove Eranos accepts smart-wallet pledges.
contract MockERC1271Wallet {
    mapping(bytes32 => bool) public approved;

    function approve(bytes32 digest) external {
        approved[digest] = true;
    }

    function isValidSignature(bytes32 hash, bytes memory) external view returns (bytes4) {
        return approved[hash] ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}
