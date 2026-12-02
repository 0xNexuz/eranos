// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

/// @title Eranos
/// @notice All-or-nothing crowdfunding settled with signed EIP-3009 pledges.
///
/// Backers never send money up front. Each backer signs an off-chain
/// `ReceiveWithAuthorization` pledge whose recipient is this contract. Funds
/// move only inside `settle`, and only if the pledges that succeed add up to
/// the campaign goal; otherwise the whole transaction reverts and nothing has
/// moved. There is no escrow balance and no refund path to get wrong.
///
/// Trust model, in plain terms:
///   - Funds safety: a pledge can only ever pay this contract, the nonce is bound
///     to one campaign, and proceeds are forwarded to that campaign's creator in
///     the same transaction. The settler cannot redirect funds.
///   - Liveness: pledge signatures are collected off-chain (see server/board.mjs).
///     If nobody holds them, nobody can settle.
///   - Token: the token is assumed to implement EIP-3009 `receiveWithAuthorization`
///     and to be a plain ERC-20 (no fees, no transfer hooks). A token that credits
///     less than the pledged value makes `settle` revert (UnexpectedTokenBehaviour).
///
/// Written for Aevum Builder Challenge #1. Testnet only, unaudited.

interface IERC20Min {
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @dev Both overloads exist on Circle-style FiatToken v2.2. Which ones the real
///      tUSD8 exposes is checked by scripts/preflight.mjs, not assumed here.
interface IReceiveWithAuthorization {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;
}

contract Eranos {
    enum Status {
        None,
        Open,
        Funded,
        Cancelled
    }

    struct Campaign {
        address creator;
        uint64 expiry; // pledging ends; only the creator may settle before this
        Status status;
        uint256 goal; // token base units (tUSD8 has 6 decimals)
        uint256 raised; // set when Funded
        string metadataURI;
    }

    /// @param from        backer who signed the authorization
    /// @param value       pledged amount in token base units
    /// @param validAfter  authorization window start (token enforces)
    /// @param validBefore authorization window end (token enforces)
    /// @param salt        backer-chosen entropy; the on-chain nonce commits to the campaign
    /// @param signature   65-byte ECDSA signature, or an ERC-1271 blob for smart wallets
    struct Pledge {
        address from;
        uint256 value;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 salt;
        bytes signature;
    }

    /// @notice After `expiry` anyone may settle for this long, then the campaign lapses.
    uint64 public constant SETTLE_GRACE = 3 days;
    uint256 public constant MAX_PLEDGES = 100;
    uint64 public constant MAX_DURATION = 365 days;

    address public immutable token;
    uint256 public nextCampaignId = 1;
    mapping(uint256 => Campaign) private _campaigns;
    uint256 private _lock = 1;

    event CampaignCreated(uint256 indexed id, address indexed creator, uint256 goal, uint64 expiry, string metadataURI);
    event PledgeAccepted(uint256 indexed id, address indexed from, uint256 value);
    event PledgeSkipped(uint256 indexed id, address indexed from, bytes32 salt);
    event CampaignFunded(uint256 indexed id, address indexed creator, uint256 raised, uint256 pledgesAccepted);
    event CampaignCancelled(uint256 indexed id);

    error ZeroGoal();
    error BadExpiry();
    error UnknownCampaign();
    error NotOpen();
    error NotCreator();
    error SettleWindowClosed();
    error OnlyCreatorBeforeExpiry();
    error BadBatch();
    error GoalNotMet(uint256 collected, uint256 goal);
    error UnexpectedTokenBehaviour();
    error TransferFailed();
    error Reentrancy();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address token_) {
        require(token_ != address(0) && token_.code.length > 0, "token not a contract");
        token = token_;
    }

    function createCampaign(uint256 goal, uint64 expiry, string calldata metadataURI) external returns (uint256 id) {
        if (goal == 0) revert ZeroGoal();
        if (expiry <= block.timestamp || expiry > block.timestamp + MAX_DURATION) revert BadExpiry();
        id = nextCampaignId++;
        _campaigns[id] = Campaign({
            creator: msg.sender,
            expiry: expiry,
            status: Status.Open,
            goal: goal,
            raised: 0,
            metadataURI: metadataURI
        });
        emit CampaignCreated(id, msg.sender, goal, expiry, metadataURI);
    }

    /// @notice Creator may cancel while still Open. Outstanding pledges can then never settle.
    function cancel(uint256 id) external {
        Campaign storage c = _campaigns[id];
        if (c.status == Status.None) revert UnknownCampaign();
        if (msg.sender != c.creator) revert NotCreator();
        if (c.status != Status.Open) revert NotOpen();
        c.status = Status.Cancelled;
        emit CampaignCancelled(id);
    }

    function getCampaign(uint256 id) external view returns (Campaign memory) {
        Campaign memory c = _campaigns[id];
        if (c.status == Status.None) revert UnknownCampaign();
        return c;
    }

    /// @notice The EIP-3009 nonce a backer must sign for a pledge to `id`.
    ///         Binding the nonce to the campaign stops a pledge made for one campaign
    ///         from being replayed into another, since every campaign shares this contract
    ///         as the authorization recipient.
    function pledgeNonce(uint256 id, address from, bytes32 salt) public view returns (bytes32) {
        return keccak256(abi.encode("ERANOS_PLEDGE_V1", address(this), block.chainid, id, from, salt));
    }

    /// @notice Pull all supplied pledges that are valid and pay the creator, or revert.
    /// @dev Invalid or failing pledges are skipped, not fatal. If what remains is below the
    ///      goal the transaction reverts and no token has moved. Before `expiry` only the
    ///      creator may settle, so a third party cannot front-run with a minimal subset.
    function settle(uint256 id, Pledge[] calldata pledges) external nonReentrant {
        Campaign storage c = _campaigns[id];
        if (c.status == Status.None) revert UnknownCampaign();
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp > uint256(c.expiry) + SETTLE_GRACE) revert SettleWindowClosed();
        if (block.timestamp <= c.expiry && msg.sender != c.creator) revert OnlyCreatorBeforeExpiry();
        if (pledges.length == 0 || pledges.length > MAX_PLEDGES) revert BadBatch();

        uint256 total;
        uint256 accepted;
        for (uint256 i = 0; i < pledges.length; i++) {
            Pledge calldata p = pledges[i];
            if (p.value == 0) {
                emit PledgeSkipped(id, p.from, p.salt);
                continue;
            }
            uint256 balBefore = IERC20Min(token).balanceOf(address(this));
            if (!_pull(p, pledgeNonce(id, p.from, p.salt))) {
                emit PledgeSkipped(id, p.from, p.salt);
                continue;
            }
            if (IERC20Min(token).balanceOf(address(this)) - balBefore != p.value) revert UnexpectedTokenBehaviour();
            total += p.value;
            accepted++;
            emit PledgeAccepted(id, p.from, p.value);
        }

        if (total < c.goal) revert GoalNotMet(total, c.goal);

        c.status = Status.Funded;
        c.raised = total;
        if (!IERC20Min(token).transfer(c.creator, total)) revert TransferFailed();
        emit CampaignFunded(id, c.creator, total, accepted);
    }

    function _pull(Pledge calldata p, bytes32 nonce) private returns (bool) {
        bytes calldata sig = p.signature;
        if (sig.length == 65) {
            bytes32 r = bytes32(sig[0:32]);
            bytes32 s = bytes32(sig[32:64]);
            uint8 v = uint8(sig[64]);
            try IReceiveWithAuthorization(token).receiveWithAuthorization(
                p.from, address(this), p.value, p.validAfter, p.validBefore, nonce, v, r, s
            ) {
                return true;
            } catch {
                return false;
            }
        }
        try IReceiveWithAuthorization(token).receiveWithAuthorization(
            p.from, address(this), p.value, p.validAfter, p.validBefore, nonce, sig
        ) {
            return true;
        } catch {
            return false;
        }
    }
}
