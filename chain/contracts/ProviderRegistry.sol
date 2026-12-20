// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title ProviderRegistry
/// @notice Providers stake USDG per (model, endpoint) to earn a public badge. Verdicts records each
///         epoch's result here and can slash a flagged stake once its dispute window has passed.
contract ProviderRegistry is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// 0 unchecked · 1 matches the official reference · 2 flagged (under review) · 3 slashed
    uint8 internal constant UNCHECKED = 0;
    uint8 internal constant MATCHED = 1;
    uint8 internal constant FLAGGED = 2;
    uint8 internal constant SLASHED = 3;

    uint64 public constant EXIT_DELAY = 7 days;

    struct Listing {
        uint256 stake;
        string endpointInfo;   // e.g. the OpenRouter endpoint tag "deepinfra/fp8"
        uint8 status;
        uint64 lastEpochChecked;
        uint64 exitAt;
        bool exists;
    }

    IERC20 public immutable token;
    uint256 public immutable minStake;
    address public verdicts;
    mapping(address => mapping(bytes32 => Listing)) private _listings;

    event VerdictsSet(address verdicts);
    event Registered(address indexed provider, bytes32 indexed modelId, uint256 stake, string endpointInfo);
    event ToppedUp(address indexed provider, bytes32 indexed modelId, uint256 amount, uint256 stake);
    event ExitRequested(address indexed provider, bytes32 indexed modelId, uint64 exitAt);
    event Withdrawn(address indexed provider, bytes32 indexed modelId, uint256 amount);
    event StatusChanged(address indexed provider, bytes32 indexed modelId, uint8 status, uint64 epochId);
    event Slashed(address indexed provider, bytes32 indexed modelId, uint256 amount, uint256 stakeLeft);

    error ZeroAddress();
    error ZeroAmount();
    error StakeTooLow();
    error AlreadyRegistered();
    error NotRegistered();
    error UnderReview();
    error ExitNotRequested();
    error ExitNotReady();
    error OnlyVerdicts();
    error VerdictsAlreadySet();

    constructor(address token_, uint256 minStake_, address owner_) Ownable(owner_) {
        if (token_ == address(0)) revert ZeroAddress();
        if (minStake_ == 0) revert ZeroAmount();
        token = IERC20(token_);
        minStake = minStake_;
    }

    modifier onlyVerdicts() {
        if (msg.sender != verdicts) revert OnlyVerdicts();
        _;
    }

    /// @notice One-time wiring to the Verdicts contract.
    function setVerdicts(address verdicts_) external onlyOwner {
        if (verdicts != address(0)) revert VerdictsAlreadySet();
        if (verdicts_ == address(0)) revert ZeroAddress();
        verdicts = verdicts_;
        emit VerdictsSet(verdicts_);
    }

    // ---------------------------------------------------------------- providers

    function register(bytes32 modelId, string calldata endpointInfo, uint256 stake) external nonReentrant {
        Listing storage l = _listings[msg.sender][modelId];
        if (l.exists) revert AlreadyRegistered();
        if (stake < minStake) revert StakeTooLow();
        token.safeTransferFrom(msg.sender, address(this), stake);
        l.stake = stake;
        l.endpointInfo = endpointInfo;
        l.status = UNCHECKED;
        l.exists = true;
        emit Registered(msg.sender, modelId, stake, endpointInfo);
    }

    function topUp(bytes32 modelId, uint256 amount) external nonReentrant {
        Listing storage l = _listings[msg.sender][modelId];
        if (!l.exists) revert NotRegistered();
        if (amount == 0) revert ZeroAmount();
        token.safeTransferFrom(msg.sender, address(this), amount);
        l.stake += amount;
        emit ToppedUp(msg.sender, modelId, amount, l.stake);
    }

    /// @notice Start the exit delay. Not possible while a flagged result is under review.
    function requestExit(bytes32 modelId) external {
        Listing storage l = _listings[msg.sender][modelId];
        if (!l.exists) revert NotRegistered();
        if (l.status == FLAGGED) revert UnderReview();
        l.exitAt = uint64(block.timestamp) + EXIT_DELAY;
        emit ExitRequested(msg.sender, modelId, l.exitAt);
    }

    function withdraw(bytes32 modelId) external nonReentrant {
        Listing storage l = _listings[msg.sender][modelId];
        if (!l.exists) revert NotRegistered();
        if (l.exitAt == 0) revert ExitNotRequested();
        if (block.timestamp < l.exitAt) revert ExitNotReady();
        if (l.status == FLAGGED) revert UnderReview();
        uint256 amount = l.stake;
        delete _listings[msg.sender][modelId];
        if (amount > 0) token.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, modelId, amount);
    }

    // ---------------------------------------------------------------- verdicts

    function recordResult(address provider, bytes32 modelId, uint64 epochId, bool flagged) external onlyVerdicts {
        Listing storage l = _listings[provider][modelId];
        if (!l.exists) revert NotRegistered();
        l.lastEpochChecked = epochId;
        l.status = flagged ? FLAGGED : MATCHED;
        emit StatusChanged(provider, modelId, l.status, epochId);
    }

    /// @notice A dispute was upheld: the flag is lifted.
    function clearFlag(address provider, bytes32 modelId) external onlyVerdicts {
        Listing storage l = _listings[provider][modelId];
        if (!l.exists) revert NotRegistered();
        l.status = MATCHED;
        emit StatusChanged(provider, modelId, MATCHED, l.lastEpochChecked);
    }

    /// @notice Takes `bps` of the stake and sends it to Verdicts, which splits it.
    function slash(address provider, bytes32 modelId, uint16 bps) external onlyVerdicts nonReentrant returns (uint256 amount) {
        Listing storage l = _listings[provider][modelId];
        if (!l.exists) revert NotRegistered();
        amount = (l.stake * bps) / 10_000;
        l.stake -= amount;
        l.status = SLASHED;
        if (amount > 0) token.safeTransfer(msg.sender, amount);
        emit Slashed(provider, modelId, amount, l.stake);
        emit StatusChanged(provider, modelId, SLASHED, l.lastEpochChecked);
    }

    // ---------------------------------------------------------------- reads

    function listing(address provider, bytes32 modelId) external view returns (Listing memory) {
        return _listings[provider][modelId];
    }

    /// @notice Registered and not on the way out.
    function isRegistered(address provider, bytes32 modelId) public view returns (bool) {
        Listing storage l = _listings[provider][modelId];
        return l.exists && l.exitAt == 0;
    }

    /// @notice What a developer checks before trusting an endpoint.
    function badge(address provider, bytes32 modelId) external view returns (uint8 status, uint256 stake, uint64 lastEpochChecked) {
        Listing storage l = _listings[provider][modelId];
        return (l.status, l.stake, l.lastEpochChecked);
    }
}
