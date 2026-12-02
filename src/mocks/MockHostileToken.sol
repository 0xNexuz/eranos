// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

// MOCK. TEST ONLY. A deliberately misbehaving token used to prove Eranos fails safe.
//   mode 0 "lying":    receiveWithAuthorization reports success but moves nothing.
//   mode 1 "reentrant": tries to call Eranos.settle again mid-pull, records the revert
//                       selector it got back, then performs a normal transfer.
contract MockHostileToken {
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;

    uint8 public mode;
    address public eranos;
    uint256 public campaignId;
    bool public reenterAttempted;
    bool public reenterSucceeded;
    bytes4 public reenterSelector;

    function setMode(uint8 m) external {
        mode = m;
    }

    function setTarget(address e, uint256 id) external {
        eranos = e;
        campaignId = id;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        return true;
    }

    function receiveWithAuthorization(
        address from, address to, uint256 value, uint256, uint256, bytes32, uint8, bytes32, bytes32
    ) external {
        if (mode == 0) return; // lies: claims success, moves nothing
        reenterAttempted = true;
        // An empty batch decodes identically for any element type, so this reaches the guard first.
        (bool ok, bytes memory ret) = eranos.call(
            abi.encodeWithSelector(
                bytes4(keccak256("settle(uint256,(address,uint256,uint256,uint256,bytes32,bytes)[])")),
                campaignId,
                new uint256[](0)
            )
        );
        reenterSucceeded = ok;
        if (ret.length >= 4) reenterSelector = bytes4(ret);
        balanceOf[from] -= value;
        balanceOf[to] += value;
    }
}
